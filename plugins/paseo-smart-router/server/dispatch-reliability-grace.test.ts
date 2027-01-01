import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSmartRouterServer } from "../index.server";
import { hostProjectsRpc } from "../shared/rpc";
import { parseSmartRouterConfig } from "../shared/settings";
import { getCodexCreditsState } from "../shared/usage-types";
import { ClusterHealthCollector } from "./cluster-health";
import { OWNER_DAEMON_PERMISSIONS } from "./projectless-paseo";
import { CooldownStore } from "./cooldown-store";
import { DecisionLogStore } from "./decision-log";
import {
  CHILD_BILLING_INITIALIZED_METADATA_KEY,
  enforceStrictNoCreditsBurnAtOpen,
  handleAgentCreateBefore,
  verifyStrictSlotAdmissionSync,
} from "./route-hook";
import { SmartRouterUsageCache, parseUsageEntriesForTest } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

const NOW = Date.parse("2026-12-31T20:00:00.000Z");

async function writeClaudeDiskIdentity(
  home: string,
  opts: { accountUuid?: string; orgUuid?: string; hasExtraUsageEnabled?: boolean },
) {
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      oauthAccount: {
        accountUuid: opts.accountUuid ?? "acct-claude-1",
        organizationUuid: opts.orgUuid ?? "org-claude-1",
        billingType: "stripe_subscription",
        hasExtraUsageEnabled: opts.hasExtraUsageEnabled ?? false,
      },
    }),
    "utf8",
  );
}

async function writeCodexDiskIdentity(home: string, accountId = "acct-codex-1") {
  await mkdir(join(home, ".codex"), { recursive: true });
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": {
        chatgpt_account_id: accountId,
        chatgpt_user_id: `user-${accountId}`,
      },
    }),
  ).toString("base64url");
  const authPath = join(home, ".codex", "auth.json");
  await writeFile(
    authPath,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: `hdr.${payload}.sig`, account_id: accountId },
    }),
    "utf8",
  );
  const past = new Date(NOW - 60_000);
  await utimes(authPath, past, past);
}

describe("bounded pure-subscription launch grace (C2/C3/H1/H3)", () => {
  test("admits verified Claude/Codex pure-sub launches during <=6h outage across direct, open, and strict route (ahead of metered, behind live healthy) and fails closed on every hazard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-grace-"));
    try {
      await writeClaudeDiskIdentity(dir, { hasExtraUsageEnabled: false });
      await writeCodexDiskIdentity(dir, "acct-codex-1");

      let clock = NOW;
      let probeReports = parseUsageEntriesForTest([
        {
          id: "claude:acct-claude-1.org-claude-1",
          sourceId: "claude",
          providerInstances: [{ id: "claude" }],
          report: {
            status: "available",
            planLabel: "Pro",
            observedAt: new Date(NOW).toISOString(),
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 34, remainingPct: 66, resetsAt: new Date(NOW + 4 * 86400_000).toISOString(), durationSeconds: 604800 },
              { id: "five_hour", label: "5h", usedPct: 20, remainingPct: 80, resetsAt: new Date(NOW + 3 * 3600_000).toISOString(), durationSeconds: 18000 },
            ],
            details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
            balances: [],
          },
        },
        {
          id: "codex:user-acct-codex-1.acct-codex-1",
          sourceId: "codex",
          providerInstances: [{ id: "codex" }],
          report: {
            status: "available",
            planLabel: "Pro",
            observedAt: new Date(NOW).toISOString(),
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 40, remainingPct: 60, resetsAt: new Date(NOW + 3 * 86400_000).toISOString(), durationSeconds: 604800 },
              { id: "five_hour", label: "5h", usedPct: 15, remainingPct: 85, resetsAt: new Date(NOW + 4 * 3600_000).toISOString(), durationSeconds: 18000 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
          },
        },
      ]);

      const statePath = join(dir, "state.json");
      const cache = new SmartRouterUsageCache({
        statePath,
        homeOverride: dir,
        now: () => clock,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeUsage: async () => probeReports,
      });

      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            strategy: "priority",
            candidates: [
              { provider: "codex", model: "gpt-6", tier: "primary" },
              { provider: "claude", model: "claude-opus-5-6", tier: "secondary" },
              { provider: "omp", model: "deepseek/deepseek-flash", tier: "fallback" },
            ],
          },
        ],
        policy: { exhaustionBehavior: "allow_fallback_tier" },
        providerControls: {
          omp: { billingMode: "metered" },
        },
      });
      const mockPaseo = {
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-6", label: "GPT-6" }], modes: [] },
              { provider: "claude", enabled: true, status: "ready", models: [{ id: "claude-opus-5-6", label: "Opus" }], modes: [] },
              { provider: "omp", enabled: true, status: "ready", models: [{ id: "deepseek/deepseek-flash", label: "DeepSeek" }], modes: [] },
            ],
          }),
        },
        usage: { list: async () => [] },
        workspaces: { ref: () => ({ refresh: async () => null }) },
      } as never;

      try {
        await cache.getHostProviders(mockPaseo, { forceRefresh: true });
        await cache.refreshUsage(mockPaseo, { forceRefresh: true });
        expect(cache.peekLastKnownGoodPureSub("claude")?.accountKey).toBeTruthy();
        expect(cache.peekLastKnownGoodPureSub("codex")?.accountKey).toBeTruthy();

        // 2 hours later: Codex is LIVE exhausted (98%), Claude probe suffers a transient outage (unavailable).
        clock = NOW + 2 * 3_600_000;
        probeReports = parseUsageEntriesForTest([
          {
            id: "codex:user-acct-codex-1.acct-codex-1",
            sourceId: "codex",
            providerInstances: [{ id: "codex" }],
            report: {
              status: "available",
              planLabel: "Pro",
              observedAt: new Date(clock).toISOString(),
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: new Date(clock + 2 * 86400_000).toISOString(), durationSeconds: 604800 },
                { id: "five_hour", label: "5h", usedPct: 50, remainingPct: 50, resetsAt: new Date(clock + 2 * 3600_000).toISOString(), durationSeconds: 18000 },
              ],
              balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
            },
          },
          {
            id: "claude:acct-claude-1.org-claude-1",
            sourceId: "claude",
            providerInstances: [{ id: "claude" }],
            report: { status: "unavailable", windows: [], balances: [] },
          },
        ]);
        await cache.refreshUsage(mockPaseo, { forceRefresh: true });

        // Live exhausted Codex MUST preserve its exhausted 98% window (never reverting to older 40%) and MUST NOT receive grace.
        expect(cache.peekLastKnownGoodPureSub("codex")?.windows.some((w) => w.usedPct >= 98)).toBe(true);
        expect(
          verifyStrictSlotAdmissionSync({
            provider: "codex",
            model: "gpt-6",
            config,
            settingsUsable: true,
            usageCache: cache,
            nowMs: clock,
            allowLaunchGrace: true,
          }).admitted,
        ).toBe(false);
        expect(cache.peekLastKnownGoodPureSub("claude")).not.toBeNull();

        const ctx = {
          paseo: mockPaseo,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
          now: () => clock,
        };

        // 1) Virtual strict route picks grace-eligible Claude instead of failing closed or burning metered DeepSeek.
        const routedStrict = await handleAgentCreateBefore(
          {
            request: {
              config: { provider: "smart-router", model: "feature", cwd: ".", title: "Child task" },
              workspaceId: "w1",
              labels: { "paseo.parent-agent-id": "p1" },
            },
          },
          ctx,
        );
        expect(routedStrict?.config?.provider).toBe("claude");
        expect(routedStrict?.metadata?.["smart-router.noCreditsBurn"]).toBe(true);

        // 1b) Virtual normal route also prefers grace-eligible Claude ahead of paid metered DeepSeek!
        const routedNormal = await handleAgentCreateBefore(
          {
            request: {
              config: { provider: "smart-router", model: "feature", cwd: ".", title: "Foreground task" },
              workspaceId: "w1",
              detached: true,
              labels: {},
            },
          },
          ctx,
        );
        expect(routedNormal?.config?.provider).toBe("claude");

        // 2) Direct strict launch on Claude succeeds via grace; live-exhausted Codex fails closed.
        const directClaude = await handleAgentCreateBefore(
          {
            request: {
              config: { provider: "claude", model: "claude-opus-5-6", cwd: ".", title: "Child" },
              workspaceId: "w1",
              labels: { "paseo.parent-agent-id": "p1" },
            },
          },
          ctx,
        );
        expect(directClaude?.metadata?.["smart-router.noCreditsBurn"]).toBe(true);
        await expect(
          handleAgentCreateBefore(
            {
              request: {
                config: { provider: "codex", model: "gpt-6", cwd: ".", title: "Child" },
                workspaceId: "w1",
                labels: { "paseo.parent-agent-id": "p1" },
              },
            },
            ctx,
          ),
        ).rejects.toThrow(/\[SR:STRICT_BILLING_GUARD\]/);

        // 3) First open (`reason: "create"`, no prior init) admits Claude via grace.
        expect(
          (
            await enforceStrictNoCreditsBurnAtOpen(
              {
                provider: "claude",
                purpose: "interactive",
                reason: "create",
                title: "Child",
                labels: { "paseo.parent-agent-id": "p1" },
                metadata: {},
                env: {},
              },
              ctx,
            )
          ).envChanged,
        ).toBe(false);

        // Hazard H1: Switch (`childBillingInitialized: true`) and `resume` MUST NOT receive grace!
        await expect(
          enforceStrictNoCreditsBurnAtOpen(
            {
              provider: "claude",
              purpose: "interactive",
              reason: "create",
              title: "Child",
              labels: { "paseo.parent-agent-id": "p1" },
              metadata: {
                "smart-router.noCreditsBurn": true,
                [CHILD_BILLING_INITIALIZED_METADATA_KEY]: true,
              },
              env: {},
            },
            ctx,
          ),
        ).rejects.toThrow(/\[SR:STRICT_BILLING_GUARD\]/);
        expect(
          verifyStrictSlotAdmissionSync({
            provider: "claude",
            model: "claude-opus-5-6",
            config,
            settingsUsable: true,
            usageCache: cache,
            nowMs: clock,
            allowLaunchGrace: false,
          }).admitted,
        ).toBe(false);

        // Hazard C3: Antigravity NEVER receives launch grace.
        expect(
          verifyStrictSlotAdmissionSync({
            provider: "antigravity",
            model: "gemini-4-neon",
            config,
            settingsUsable: true,
            usageCache: cache,
            nowMs: clock,
            allowLaunchGrace: true,
          }).admitted,
        ).toBe(false);

        // Hazard: Expired (>6h) LKG fails closed.
        expect(
          verifyStrictSlotAdmissionSync({
            provider: "claude",
            model: "claude-opus-5-6",
            config,
            settingsUsable: true,
            usageCache: cache,
            nowMs: NOW + 6 * 3_600_000 + 60_000,
            allowLaunchGrace: true,
          }).admitted,
        ).toBe(false);

        // Hazard H5: Surplus pump launches (`smart-router.pump-message-id`) and legacy strict sessions without
        // freshLaunch MUST NOT receive launch grace.
        await expect(
          handleAgentCreateBefore(
            {
              request: {
                config: { provider: "claude", model: "claude-opus-5-6", cwd: ".", title: "Pump child" },
                workspaceId: "w1",
                labels: { "paseo.parent-agent-id": "p1", "smart-router.pump-message-id": "pump-1" },
              },
            },
            ctx,
          ),
        ).rejects.toThrow(/\[SR:STRICT_BILLING_GUARD\]/);
        await expect(
          enforceStrictNoCreditsBurnAtOpen(
            {
              provider: "claude",
              purpose: "interactive",
              reason: "create",
              title: "Legacy strict switch",
              labels: { "paseo.parent-agent-id": "p1" },
              metadata: { "smart-router.noCreditsBurn": true },
              env: {},
            },
            ctx,
          ),
        ).rejects.toThrow(/\[SR:STRICT_BILLING_GUARD\]/);

        // Hazard H4: Model-specific Opus exhaustion (100%) blocks Opus grace even when global weekly is 35%,
        // while non-Opus Sonnet remains admitted via the global pool.
        probeReports = parseUsageEntriesForTest([
          {
            id: "claude:acct-claude-1.org-claude-1",
            sourceId: "claude",
            providerInstances: [{ id: "claude" }],
            report: {
              status: "available",
              planLabel: "Pro",
              observedAt: new Date(clock).toISOString(),
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 35, remainingPct: 65, resetsAt: new Date(clock + 4 * 86400_000).toISOString(), durationSeconds: 604800 },
                { id: "seven_day_opus", label: "Weekly Opus", usedPct: 100, remainingPct: 0, resetsAt: new Date(clock + 4 * 86400_000).toISOString(), durationSeconds: 604800 },
                { id: "five_hour", label: "5h", usedPct: 20, remainingPct: 80, resetsAt: new Date(clock + 3 * 3600_000).toISOString(), durationSeconds: 18000 },
              ],
              details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
              balances: [],
            },
          },
        ]);
        await cache.refreshUsage(mockPaseo, { forceRefresh: true });
        probeReports = parseUsageEntriesForTest([
          {
            id: "claude:acct-claude-1.org-claude-1",
            sourceId: "claude",
            providerInstances: [{ id: "claude" }],
            report: { status: "unavailable", windows: [], balances: [] },
          },
        ]);
        await cache.refreshUsage(mockPaseo, { forceRefresh: true });
        expect(
          verifyStrictSlotAdmissionSync({
            provider: "claude",
            model: "claude-opus-5-6",
            config,
            settingsUsable: true,
            usageCache: cache,
            nowMs: clock,
            allowLaunchGrace: true,
          }).admitted,
        ).toBe(false);
        expect(
          verifyStrictSlotAdmissionSync({
            provider: "claude",
            model: "claude-sonnet-4-6",
            config,
            settingsUsable: true,
            usageCache: cache,
            nowMs: clock,
            allowLaunchGrace: true,
          }).admitted,
        ).toBe(true);

        // Hazard H3: Unreadable/corrupt Claude settings.json revokes grace rather than looking clean.
        await mkdir(join(dir, ".claude"), { recursive: true });
        await writeFile(join(dir, ".claude", "settings.json"), "{corrupt json", "utf8");
        await cache.refreshDefaultHomeApiKeys();
        expect(cache.peekLastKnownGoodPureSub("claude")).toBeNull();
        expect(
          verifyStrictSlotAdmissionSync({
            provider: "claude",
            model: "claude-sonnet-4-6",
            config,
            settingsUsable: true,
            usageCache: cache,
            nowMs: clock,
            allowLaunchGrace: true,
          }).admitted,
        ).toBe(false);
        await rm(join(dir, ".claude", "settings.json"), { force: true });

        // Hazard H2: Negative credits classify as unknown, and cold-start persisted zero credits
        // CANNOT mint fresh Codex LKG when live report omits balances.
        expect(
          getCodexCreditsState({
            sourceId: "codex",
            status: "available",
            windows: [],
            balances: [{ id: "credits", label: "Credits", remaining: -5, unit: "credits" }],
          }),
        ).toBe("unknown");

        // Hazard C2: Enabling Claude extra_usage on disk immediately revokes grace!
        await writeClaudeDiskIdentity(dir, { hasExtraUsageEnabled: true });
        await cache.refreshDefaultHomeApiKeys();
        expect(cache.peekLastKnownGoodPureSub("claude")).toBeNull();
        expect(
          verifyStrictSlotAdmissionSync({
            provider: "claude",
            model: "claude-opus-5-6",
            config,
            settingsUsable: true,
            usageCache: cache,
            nowMs: clock,
            allowLaunchGrace: true,
          }).admitted,
        ).toBe(false);

        // Hazard H2/H3: Cold-start cache instance on same statePath does NOT inherit persisted grace
        // and cannot mint Codex LKG from a balance-omitting report using persisted zero balance.
        await writeClaudeDiskIdentity(dir, { hasExtraUsageEnabled: false });
        const coldCache = new SmartRouterUsageCache({
          statePath,
          homeOverride: dir,
          now: () => clock,
          readDisabledProviders: async () => new Set(),
          readProviderMetaResult: async () => ({ readError: false, meta: [] }),
          probeUsage: async () =>
            parseUsageEntriesForTest([
              {
                id: "codex:user-acct-codex-1.acct-codex-1",
                sourceId: "codex",
                providerInstances: [{ id: "codex" }],
                report: {
                  status: "available",
                  planLabel: "Pro",
                  observedAt: new Date(clock).toISOString(),
                  windows: [
                    { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: new Date(clock + 3 * 86400_000).toISOString(), durationSeconds: 604800 },
                  ],
                  balances: [],
                },
              },
            ]),
        });
        try {
          await coldCache.refreshDefaultHomeApiKeys();
          await coldCache.refreshUsage(mockPaseo, { forceRefresh: true });
          expect(coldCache.peekLastKnownGoodPureSub("claude")).toBeNull();
          expect(coldCache.peekLastKnownGoodPureSub("codex")).toBeNull();
        } finally {
          coldCache.dispose();
        }
      } finally {
        cache.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("unified disk-check coordinator concurrency (H2)", () => {
  test("reverse concurrency, parallel different creditsProviders, mid-read invalidation retry, and dispose all behave cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-disk-coord-"));
    try {
      await writeCodexDiskIdentity(dir, "acct-coord");
      let metaCalls = 0;
      let holdFirstMeta = true;
      let releaseFirstMeta!: () => void;
      const firstMetaEntered = Promise.withResolvers<void>();

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        metaWaitTimeoutMs: 500,
        now: () => NOW,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => {
          metaCalls += 1;
          if (metaCalls === 1 && holdFirstMeta) {
            firstMetaEntered.resolve();
            await new Promise<void>((r) => {
              releaseFirstMeta = r;
            });
          }
          return { readError: false, meta: [] };
        },
        probeUsage: async () => [],
      });

      try {
        // 1) Reverse concurrency: refreshDefaultHomeApiKeys starts FIRST, getProviderMeta(true) arrives mid-read.
        const diskCheckPromise = cache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex"] });
        await firstMetaEntered.promise;
        const metaPromise = cache.getProviderMeta(true);
        // Parallel second disk check with different creditsProviders also queues cleanly under shared deadline.
        const diskCheck2Promise = cache.refreshDefaultHomeApiKeys({ creditsProviders: ["claude"] });
        await Promise.resolve();
        holdFirstMeta = false;
        releaseFirstMeta();
        const [res1, metaRes, res2] = await Promise.all([diskCheckPromise, metaPromise, diskCheck2Promise]);
        expect(res1.verified).toBe(true);
        expect(res2.verified).toBe(true);
        expect(Array.isArray(metaRes)).toBe(true);
        expect("codex" in res1.revocationSeqByProvider).toBe(true);
        expect("claude" in res2.revocationSeqByProvider).toBe(true);

        // 2) Mid-read invalidation triggers 1 bounded retry and succeeds cleanly.
        let invalidatedOnce = false;
        const retryCache = new SmartRouterUsageCache({
          statePath: join(dir, "state-retry.json"),
          homeOverride: dir,
          metaWaitTimeoutMs: 500,
          now: () => NOW,
          readDisabledProviders: async () => new Set(),
          readProviderMetaResult: async () => {
            if (!invalidatedOnce) {
              invalidatedOnce = true;
              retryCache.invalidateHostProviders("codex");
            }
            return { readError: false, meta: [] };
          },
          probeUsage: async () => [],
        });
        try {
          const retryRes = await retryCache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex"] });
          expect(retryRes.verified).toBe(true);
        } finally {
          retryCache.dispose();
        }

        // 3) Dispose mid-wait returns verified: false immediately without throwing.
        let releaseDisposedMeta!: () => void;
        const disposeEntered = Promise.withResolvers<void>();
        const disposeCache = new SmartRouterUsageCache({
          statePath: join(dir, "state-dispose.json"),
          homeOverride: dir,
          metaWaitTimeoutMs: 500,
          now: () => NOW,
          readDisabledProviders: async () => new Set(),
          readProviderMetaResult: async () => {
            disposeEntered.resolve();
            await new Promise<void>((r) => {
              releaseDisposedMeta = r;
            });
            return { readError: false, meta: [] };
          },
          probeUsage: async () => [],
        });
        const pendingMeta = disposeCache.getProviderMeta(true);
        await disposeEntered.promise;
        const pendingDisk = disposeCache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex"] });
        await Promise.resolve();
        disposeCache.dispose();
        releaseDisposedMeta();
        await pendingMeta;
        expect((await pendingDisk).verified).toBe(false);
      } finally {
        cache.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("cross-host private project cache & path-free peer subscription visibility (H4)", () => {
  test("syncClusterProjectsCache writes 0600 private cache with host/freshness/epoch checks while usage-source exposes path-free peer headroom", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-cluster-proj-"));
    try {
      const paseoHome = join(dir, ".paseo");
      await mkdir(join(paseoHome, "projects"), { recursive: true });
      await writeFile(
        join(paseoHome, "projects", "projects.json"),
        JSON.stringify([
          { projectId: "proj_vault", rootPath: "/opt/projects/vault", archivedAt: null },
          { projectId: "proj_archived", rootPath: "/opt/projects/old", archivedAt: "2026-01-01T00:00:00Z" },
        ]),
        "utf8",
      );

      let epoch = 1;
      const collector = new ClusterHealthCollector();
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_host_a",
        peers: [{ serverId: "srv_host_b" }, { serverId: "srv_spoof" }],
        nowMs: NOW,
        paseoHome,
        expectedEpoch: 1,
        epochSource: { instanceId: "i1", currentEpoch: () => epoch },
        fetchPeerProjects: async (serverId) => {
          if (serverId === "srv_host_b") {
            return {
              serverId: "srv_host_b",
              sampledAt: new Date(NOW).toISOString(),
              projects: [
                { projectId: "proj_alpha", rootPath: "/opt/projects/alpha" },
                { projectId: "proj_rel", rootPath: "relative/bad" },
              ],
            };
          }
          // Spoofed serverId mismatch MUST be rejected.
          return {
            serverId: "srv_other",
            sampledAt: new Date(NOW).toISOString(),
            projects: [{ projectId: "proj_bad", rootPath: "/tmp/bad" }],
          };
        },
      });

      const cachePath = join(paseoHome, "plugin-data", "paseo-smart-router", "cluster-projects.json");
      const mode = (await stat(cachePath)).mode & 0o777;
      expect(mode).toBe(0o600);
      const written = JSON.parse(await readFile(cachePath, "utf8"));
      expect(written.selfServerId).toBe("srv_host_a");
      expect(written.hosts.srv_host_a.projects).toEqual({ proj_vault: "/opt/projects/vault" });
      expect(written.hosts.srv_host_b.projects).toEqual({ proj_alpha: "/opt/projects/alpha" });
      expect(written.hosts.srv_spoof).toBeUndefined();

      // Epoch drift aborts write without clobbering existing cache.
      epoch = 2;
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_host_a",
        peers: [{ serverId: "srv_host_b" }],
        nowMs: NOW + 1000,
        paseoHome,
        expectedEpoch: 1,
        epochSource: { instanceId: "i1", currentEpoch: () => epoch },
        fetchPeerProjects: async () => ({
          serverId: "srv_host_b",
          sampledAt: new Date(NOW + 1000).toISOString(),
          projects: [],
        }),
      });
      expect(JSON.parse(await readFile(cachePath, "utf8")).hosts.srv_host_b.projects).toEqual({
        proj_alpha: "/opt/projects/alpha",
      });

      // H6: hostProjectsRpc enforces owner caller authorization before returning project paths.
      const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const fakeServer = {
        host: { id: "srv_host_a", label: "Host A" },
        registerSettings: () => ({
          read: async () => ({ valid: true, values: {} }),
          write: async () => {},
          subscribe: () => () => {},
        }),
        registerUsageSource: () => {},
        registerProvider: () => {},
        registerTool: () => {},
        subscribe: () => {},
        handle: (def: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          rpcHandlers.set(def.name, handler);
        },
        addHook: () => () => {},
      };
      const disposeSrv = createSmartRouterServer(fakeServer as never, {
        usageCacheDeps: {
          statePath: join(dir, "srv-state.json"),
          homeOverride: dir,
          now: () => NOW,
          probeUsage: async () => [],
          readDisabledProviders: async () => new Set(),
          readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        },
        agyScheduleHookDeps: { homeOverride: dir, paseoHome, platform: "darwin" },
        discoverRetainedDirs: async () => [],
      });
      try {
        const handler = rpcHandlers.get(hostProjectsRpc.name);
        expect(handler).toBeDefined();
        await expect(
          handler!({}, { account: { id: "guest-1", permissions: ["daemon.read"] } }),
        ).rejects.toThrow(/Owner permissions required/);
        await expect(
          handler!(
            {},
            {
              account: { id: "owner-1", permissions: [...OWNER_DAEMON_PERMISSIONS] },
              origin: { agentId: "agent-1" },
            },
          ),
        ).rejects.toThrow(/Owner permissions required/);
        const ownerRes = (await handler!(
          {},
          { account: { id: "plugin:paseo-smart-router", service: true, permissions: [...OWNER_DAEMON_PERMISSIONS] } },
        )) as {
          serverId: string;
          projects: Array<{ projectId: string; rootPath: string }>;
        };
        expect(ownerRes.serverId).toBe("srv_host_a");
        expect(ownerRes.projects).toEqual([{ projectId: "proj_vault", rootPath: "/opt/projects/vault" }]);
      } finally {
        disposeSrv();
      }

      // Usage source surfaces path-free Peer · Host A subscription headroom without leaking paths or emails.
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeUsage: async () => [],
      });
      const fakeCluster = {
        peekClusterStatus: () => ({
          generatedAt: new Date(NOW).toISOString(),
          selfServerId: "srv_host_b",
          hosts: [
            {
              serverId: "srv_host_a",
              label: "Host A",
              isSelf: false,
              online: true,
              sampledAt: new Date(NOW).toISOString(),
              state: "ready" as const,
              reason: "空闲",
              hostRole: "interactive" as const,
              preferredForHeavy: false,
              hostNote: "",
              cpuCores: 12,
              loadAvg1m: 1,
              cpuBusyPct: 10,
              totalMemoryGiB: 24,
              availableMemoryGiB: 10,
              freeDiskGiB: 100,
              runningAgents: 1,
              maxRunningAgents: 2,
              busyProcessMatches: [],
              availableProviders: ["claude"],
              availableFamilies: ["claude" as const],
              readySubscriptionPools: [
                { family: "claude" as const, provider: "claude", weeklyRemainingPct: 66, sessionRemainingPct: 90 },
              ],
              disabledFamilies: [],
              providerFamilies: { claude: "claude" as const },
              eligibleForOffload: true,
              telemetrySource: "smart_router_rpc" as const,
            },
          ],
          recommendations: {
            heavyNonClaude: { workload: "heavy_non_claude" as const, recommendedServerId: null, recommendedLabel: null, fallbackToSelf: false, reason: "" },
            lightweight: { workload: "lightweight" as const, recommendedServerId: "srv_host_a", recommendedLabel: "Host A", fallbackToSelf: false, reason: "" },
            claudeOnly: { workload: "claude_only" as const, recommendedServerId: "srv_host_a", recommendedLabel: "Host A", fallbackToSelf: false, reason: "" },
          },
        }),
        peekClusterAgeMs: () => 5_000,
        isClusterStale: () => false,
      } as unknown as ClusterHealthCollector;
      const source = createSmartRouterUsageSource({
        getConfig: () => parseSmartRouterConfig({}),
        usageCache: cache,
        cooldownStore: new CooldownStore(join(dir, "cooldowns.json")),
        clusterHealth: fakeCluster,
        now: () => NOW,
      });
      try {
        const report = await source.fetch({ kind: "host-summary" }, {} as never);
        const peerRow = report.details?.find((d) => d.id === "cluster-peer-pools:srv_host_a");
        expect(peerRow?.label).toBe("Peer · Host A");
        expect(peerRow?.value).toContain("claude");
        expect(peerRow?.value).toContain("Weekly 66% rem");
        expect(JSON.stringify(report)).not.toContain("/opt/projects");
      } finally {
        cache.dispose();
      }
      // Keep chmod imported check clean
      await chmod(cachePath, 0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
