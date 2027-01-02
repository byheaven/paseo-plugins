import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import {
  ClusterHealthCollector,
  readLocalHostProjectsSnapshot,
  summarizeProcesses,
  matchBusyProcessPatterns,
  matchBusyProcessPatternsDetailed,
  parseMacVmStatAvailableBytes,
} from "./cluster-health";
import { hostHealthSnapshotSchema, recommendClusterHost } from "../shared/cluster";
import { createClusterRoutingTool } from "./cluster-tool";
import {
  assessHostCapacity,
  classifyLinuxProcLocks,
  decodeLinuxDeviceNumbers,
  isInodeLockedInProcLocks,
  isNestedLinuxPidNamespace,
  parseResourceLockMetadata,
  probeResourceLocks,
  probeWorktree,
} from "./host-capacity";
import { CooldownStore } from "./cooldown-store";
import { probeCodexAppServerSnapshot } from "./engine-profile-probes";
import { HostStateEpochTracker } from "./state-epoch";
import { SmartRouterUsageCache } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

describe("parseMacVmStatAvailableBytes", () => {
  test("conservatively sums free, inactive, and speculative pages excluding purgeable overlap", () => {
    const sample = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                10000.",
      "Pages active:                             200000.",
      "Pages inactive:                           300000.",
      "Pages speculative:                         20000.",
      "Pages throttled:                               0.",
      "Pages wired down:                         150000.",
      "Pages purgeable:                           30000.",
    ].join("\n");

    const bytes = parseMacVmStatAvailableBytes(sample);
    expect(bytes).toBe((10000 + 300000 + 20000) * 16384);
  });

  test("returns null on empty or unparseable output", () => {
    expect(parseMacVmStatAvailableBytes("")).toBeNull();
    expect(parseMacVmStatAvailableBytes("unexpected output")).toBeNull();
  });
});

describe("matchBusyProcessPatterns", () => {
  test("matches configured process regexes case-insensitively and reports invalid regexes", () => {
    const psLines = [
      "/usr/sbin/syslogd",
      "/Users/dev/actions-runner/bin/Runner.Worker spawnclient 152 155",
      "xcodebuild -workspace App.xcworkspace -scheme App archive",
    ];

    const detailed = matchBusyProcessPatternsDetailed(psLines, [
      "Runner\\.Worker",
      "xcodebuild.*archive",
      "[unclosed-regex",
      "nonexistent-tool",
    ]);

    expect(detailed.matches).toEqual(["Runner\\.Worker", "xcodebuild.*archive"]);
    expect(detailed.invalidPatterns).toEqual(["[unclosed-regex"]);
    expect(matchBusyProcessPatterns(psLines, ["Runner\\.Worker"])).toEqual(["Runner\\.Worker"]);
  });

  test("returns empty array when no pattern matches", () => {
    expect(matchBusyProcessPatterns(["node server.js"], ["Runner\\.Worker"])).toEqual([]);
  });

  test("CL-13: rejects >120-char and high-backtracking regexes into invalidPatterns and flags truncated unmatched lines", () => {
    const evilInput = `${"a".repeat(40)}!`;
    const over121 = "x".repeat(121);
    const start = Date.now();
    const detailed = matchBusyProcessPatternsDetailed([evilInput], ["(a+)+$", over121]);
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(200);
    expect(detailed.matches).toEqual([]);
    expect(detailed.invalidPatterns).toEqual(["(a+)+$", over121]);

    // Overly long process line whose tail was truncated must signal incomplete scan when unmatched.
    const longLine = `${"node ".repeat(1200)}Runner.Worker`;
    const truncRes = matchBusyProcessPatternsDetailed([longLine], ["Runner\\.Worker"]);
    expect((truncRes as { truncatedLines?: number }).truncatedLines).toBeGreaterThan(0);
  });
});

describe("ClusterHealthCollector credits freshness and stateEpoch isolation (CL-4, CL-6)", () => {
  const NOW = Date.parse("2026-12-26T10:00:00.000Z");

  test("CL-4: probeCodexAppServerSnapshot emits observedAt + credits state, and collectLocalHostHealth passes snapshotFetchedAtMs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-cl4-"));
    const prevPath = process.env.PATH;
    try {
      const binDir = join(dir, "bin");
      await mkdir(binDir, { recursive: true, mode: 0o700 });
      const fakeCodex = join(binDir, "codex");
      await writeFile(
        fakeCodex,
        `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\\n");
  if (msg.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { account: { type: "chatgpt", email: "plus@example.com", planType: "plus", accountId: "acct-plus" } } }) + "\\n");
  if (msg.id === 3) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { accountId: "acct-plus", rateLimits: { planType: "plus", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: ${Math.floor((NOW + 3600_000) / 1000)} }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: ${Math.floor((NOW + 86400_000) / 1000)} }, credits: { hasCredits: true, balance: 500, unlimited: false } } } }) + "\\n");
});
`,
        { mode: 0o755 },
      );

      const codexHome = join(dir, ".ai-accounts", "codex", "plus");
      await mkdir(codexHome, { recursive: true, mode: 0o700 });
      await chmod(codexHome, 0o700);
      await writeFile(
        join(codexHome, "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-plus", access_token: "tok" } }),
        { mode: 0o600 },
      );

      const probed = await probeCodexAppServerSnapshot(codexHome, undefined, {
        homeOverride: dir,
        codexCommand: fakeCodex,
        now: () => NOW,
      });
      expect(probed.status).toBe("available");
      expect(probed.accountId).toBe("acct-plus");
      expect(probed.creditsState).toBe("positive");
      expect(probed.creditsRemaining).toBe(500);
      expect(probed.observedAt).toBe(new Date(NOW).toISOString());

      // Even if a report omits per-report observedAt, collectLocalHostHealth uses peekUsageSnapshot().fetchedAtMs.
      let clock = NOW;
      const reportNoObserved: NormalizedUsageReport = {
        sourceId: "codex-plus",
        status: "available",
        planLabel: "plus",
        accountLabel: "plus@example.com",
        authStatus: "authenticated",
        windows: [
          { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 3600_000).toISOString(), durationSeconds: 18000 },
          { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 86400_000).toISOString(), durationSeconds: 604800 },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => clock,
        probeUsage: async () => [
          {
            ...reportNoObserved,
            sourceId: "codex",
            _accountId: "acct-plus",
            _providerInstanceIds: ["codex-plus"],
          } as NormalizedUsageReport,
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-plus",
              label: "Codex Plus",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: codexHome,
              authStatus: "authenticated",
              accountLabel: "plus@example.com",
              familyDisabledOnHost: false,
            },
          ],
        }),
      });
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const fakePaseo = {
        hosts: { list: async () => ({ self: { serverId: "host-self-1", label: "Local Host" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [] }) },
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex-plus", label: "Codex Plus", available: true, enabled: true }],
          }),
        },
      };
      const cfg = parseSmartRouterConfig({
        cluster: { maxCpuBusyPct: 100, minAvailableMemoryGiB: 0.5, minFreeDiskGiB: 1, maxRunningAgents: 8 },
        providerControls: {
          "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      try {
        await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
        const collector = new ClusterHealthCollector();
        const freshHealth = await collector.collectLocalHostHealth({
          paseo: fakePaseo as never,
          config: cfg,
          usageCache: cache,
          cooldownStore,
          refresh: true,
          nowMs: clock,
        });
        expect(freshHealth.availableProviders).toContain("codex-plus");

        // Positive control: once snapshot ages > 60s, exhausted credits slot is excluded again.
        clock += 65_000;
        const staleHealth = await collector.collectLocalHostHealth({
          paseo: fakePaseo as never,
          config: cfg,
          usageCache: cache,
          cooldownStore,
          refresh: true,
          nowMs: clock,
        });
        expect(staleHealth.availableProviders).not.toContain("codex-plus");
      } finally {
        cache.dispose();
        cooldownStore.dispose();
      }
    } finally {
      process.env.PATH = prevPath;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CL-6: disk changes invalidate admission immediately and provider edits invalidate the summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-cl6-"));
    const previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    const trees = join(dir, "worktrees");
    try {
      await mkdir(trees);
      const epoch = new HostStateEpochTracker();
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "codex",
            status: "available",
            planLabel: "plus",
            accountLabel: "plus@example.com",
            observedAt: new Date(NOW).toISOString(),
            windows: [
              { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 3600_000).toISOString(), durationSeconds: 18000 },
              { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 86400_000).toISOString(), durationSeconds: 604800 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
          },
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const fakePaseo = {
        hosts: { list: async () => ({ self: { serverId: "host-self-2", label: "Host" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [] }) },
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, enabled: true }],
          }),
        },
      };
      try {
        await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
        const collector = new ClusterHealthCollector({ stateEpoch: epoch });
        const cfgAllow = parseSmartRouterConfig({
          providerControls: { codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" } },
        });
        const cfgRevoked = parseSmartRouterConfig({
          providerControls: { codex: { paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" } },
        });

        const sample = () => collector.collectClusterStatus({
          paseo: fakePaseo as never,
          config: cfgAllow,
          usageCache: cache,
          cooldownStore,
          refresh: false,
          nowMs: NOW,
          stateEpoch: epoch,
        });
        const first = await sample();
        expect(first.hosts[0]?.worktree?.status).toBe("ready");
        expect(first.stateEpoch).toBe(0);
        expect(first.hosts[0]?.availableProviders).toContain("codex");
        expect(collector.peekClusterStatus()?.stateEpoch).toBe(0);

        await rm(trees, { recursive: true });
        const detached = await sample();
        expect(detached.hosts[0]?.state).toBe("degraded");
        expect(detached.hosts[0]?.eligibleForOffload).toBe(false);
        expect(detached.recommendations.heavyNonClaude.recommendedServerId).toBeNull();
        await mkdir(trees);
        expect((await sample()).hosts[0]?.worktree?.status).toBe("ready");

        epoch.bump("settings_changed", "codex");
        expect(collector.peekClusterStatus()).toBeNull();
        const second = await collector.collectClusterStatus({
          paseo: fakePaseo as never,
          config: cfgRevoked,
          usageCache: cache,
          cooldownStore,
          refresh: false,
          nowMs: NOW + 1_000,
          stateEpoch: epoch,
        });
        expect(second.stateEpoch).toBe(1);
        expect(second.hosts[0]?.availableProviders).not.toContain("codex");
      } finally {
        cache.dispose();
        cooldownStore.dispose();
      }
    } finally {
      if (previousHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previousHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("live cluster admission", () => {
  const limits = parseSmartRouterConfig({ cluster: {
    enabled: true, maxRunningAgents: 2, maxCpuBusyPct: 75, minAvailableMemoryGiB: 4,
  } }).cluster;
  const inputs: Parameters<typeof assessHostCapacity>[1] = {
    cpuCores: 12, cpuBusyPct: 46, availableMemoryGiB: 9.2, freeDiskGiB: 85,
    runningAgents: 3, memoryPressure: false,
    worktree: { status: "ready", freeDiskGiB: 80 },
  };
  const builds = (cpu: number) => summarizeProcesses([
    "11 1 0.2 4096 Runner.Worker",
    "12 11 0.0 4096 xcodebuild archive",
    `13 12 ${cpu} 1048576 swift-frontend`,
    "14 1 0.0 4000 " + "x".repeat(5000),
  ].join("\n"), ["Runner\\.Worker", "xcodebuild.*archive"]);
  const makeHost = (id: string, sample = inputs, processes = builds(70)) => {
    const capacity = assessHostCapacity(limits, sample, processes);
    return hostHealthSnapshotSchema.parse({
      ...sample, ...capacity, serverId: id, label: id, online: true, sampledAt: new Date().toISOString(),
      isSelf: id === "local", hostRole: id === "local" ? "interactive" : "compute",
      maxRunningAgents: limits.maxRunningAgents, availableProviders: ["codex"],
      busyProcessMatches: processes.matches, eligibleForOffload: true,
    });
  };
  const route = (hosts: ReturnType<typeof makeHost>[]) => recommendClusterHost({
    hosts, selfServerId: "local", workload: "heavy_non_claude",
  }).recommendedServerId;

  test("idle CI and extra agents can offload, busy descendants and host pressure back off independently", () => {
    const local = makeHost("local");
    const compute = makeHost("peer");
    expect(compute.busyProcessMatches).toContain("Runner\\.Worker");
    expect(compute.headroom?.processCpuCores).toBeCloseTo(0.7, 1);
    expect(compute.headroom?.processRssGiB).toBeCloseTo(1, 1);
    expect(compute.headroom?.cpuCores).toBeGreaterThan(3);
    expect(compute.headroom?.memoryGiB).toBeGreaterThan(5);
    expect(route([local, compute])).toBe("peer");
    for (const missing of [
      summarizeProcesses("", ["build"]),
      summarizeProcesses("11 1 950.0 4096 worker", ["(a+)+$"]),
    ]) {
      const peer = makeHost("peer", inputs, missing);
      expect(peer.state).toBe("degraded");
      expect(route([local, peer])).toBe("local");
    }
    const clear = summarizeProcesses("11 1 0.0 4096 editor", ["build"]);
    expect(route([local, makeHost("peer", inputs, clear)])).toBe("peer");
    for (const busy of [
      makeHost("peer", inputs, builds(960)),
      makeHost("peer", { ...inputs, cpuBusyPct: 97 }),
      makeHost("peer", { ...inputs, availableMemoryGiB: 1 }),
      makeHost("peer", { ...inputs, memoryPressure: true }),
      makeHost("peer", { ...inputs, worktree: { status: "ready", freeDiskGiB: 0 } }),
    ]) {
      expect(busy.state).toBe("resource_pressure");
      expect(route([local, busy])).toBe("local");
      expect(route([busy])).toBeNull();
    }
    expect(route([local, compute])).toBe("peer");
  });

  test("a broken link, non-directory, unwritable root or writable mount stub cannot attract a task", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sr-volumes-")));
    const volumes = join(root, "volumes");
    const target = join(volumes, "disk", "trees");
    const link = join(root, "worktrees");
    const other = makeHost("peer");
    const sample = async () => makeHost("local", { ...inputs, worktree: await probeWorktree(link, volumes) });
    try {
      await symlink(target, link);
      const absent = await sample();
      await mkdir(target, { recursive: true });
      const stub = await sample();
      expect(route([stub, other])).toBe("peer");
      expect(stub.worktree?.status).toBe("unmounted");
      await rm(link);
      await writeFile(link, "file");
      const file = await sample();
      for (const broken of [absent, stub, file]) {
        expect(broken.state).toBe("degraded");
        expect(route([broken])).toBeNull();
        expect(recommendClusterHost({
          hosts: [broken, other], selfServerId: "local", workload: "lightweight",
        }).recommendedServerId).toBe("peer");
      }
      await rm(link);
      await mkdir(link);
      if (process.getuid?.() !== 0) {
        await chmod(link, 0o500);
        expect(route([await sample()])).toBeNull();
        await chmod(link, 0o700);
      }
      expect(route([await sample()])).toBe("local");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("E11: remote listProjects sync sanitizes oversized fields, deduplicates, caps at 256, and preserves cache on malformed payload", async () => {
    const home = await mkdtemp(join(tmpdir(), "sr-e11-projects-"));
    const socket = join(home, "owner.sock");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    let remoteProjects: unknown = [];
    const server = Bun.serve({
      unix: socket,
      fetch(req, srv) {
        if (!srv.upgrade(req)) return new Response(null, { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const frame = JSON.parse(String(raw));
          const send = (type: string, payload: object) =>
            ws.send(JSON.stringify({ type: "session", message: { type, payload } }));
          if (frame.type === "hello") {
            send("status", {
              status: "server_info",
              serverId: "srv_local_e11",
              features: { projectlessWorkspaces: true, connectedHosts: true },
            });
            return;
          }
          const msg = frame.message;
          if (!msg) return;
          if (msg.type === "hosts.route.open.request") {
            send("hosts.route.open.response", {
              requestId: msg.requestId,
              routeId: "route_e11",
            });
            return;
          }
          if (msg.type === "hosts.route.frame.request" && typeof msg.data === "string") {
            const inner = JSON.parse(msg.data);
            const sendInner = (type: string, payload: object) =>
              send("hosts.route.frame", {
                subscriptionId: msg.routeId,
                data: JSON.stringify({ type: "session", message: { type, payload } }),
                binary: false,
              });
            if (inner.type === "hello") {
              sendInner("status", {
                status: "server_info",
                serverId: "srv_peer_e11",
                features: { projectlessWorkspaces: true },
              });
            } else if (inner.message?.type === "project.list.request") {
              sendInner("project.list.response", {
                requestId: inner.message.requestId,
                projects: remoteProjects,
              });
            }
          }
        },
      },
    });
    try {
      await writeFile(
        join(home, "paseo.pid"),
        JSON.stringify({ pid: process.pid, serverId: "srv_local_e11", ownerEndpoint: socket }),
      );
      await mkdir(join(home, "projects"), { recursive: true, mode: 0o700 });
      await writeFile(
        join(home, "projects", "projects.json"),
        JSON.stringify([
          { projectId: "local_ok", rootPath: "/opt/local/ok" },
          { projectId: "x".repeat(129), rootPath: "/opt/local/long-id" },
          { projectId: "local_long_path", rootPath: "/" + "a".repeat(1025) },
        ]),
      );
      const localSnap = await readLocalHostProjectsSnapshot("srv_local_e11", Date.parse("2027-01-02T00:00:00Z"), home);
      expect(localSnap.projects).toEqual([{ projectId: "local_ok", rootPath: "/opt/local/ok" }]);

      const collector = new ClusterHealthCollector();
      const cachePath = join(home, "plugin-data", "paseo-smart-router", "cluster-projects.json");
      let clock = Date.parse("2027-01-02T00:00:00Z");

      // 1) Failure-path repro: >256 entries + duplicates must keep first 256 unique entries instead of wiping 100%.
      remoteProjects = [
        { projectId: "p0", projectRootPath: "/opt/proj/0" },
        { projectId: "p0", projectRootPath: "/opt/proj/dup-ignored" },
        ...Array.from({ length: 260 }, (_, i) => ({
          projectId: `p${i + 1}`,
          projectRootPath: `/opt/proj/${i + 1}`,
        })),
      ];
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_local_e11",
        peers: [{ serverId: "srv_peer_e11" }],
        nowMs: clock,
        paseoHome: home,
      });
      const cached256 = JSON.parse(await readFile(cachePath, "utf8"));
      expect((await stat(cachePath)).mode & 0o777).toBe(0o600);
      expect(Object.keys(cached256.hosts.srv_peer_e11.projects)).toHaveLength(256);
      expect(cached256.hosts.srv_peer_e11.projects.p0).toBe("/opt/proj/0");
      expect(cached256.hosts.srv_peer_e11.projects.p255).toBe("/opt/proj/255");
      expect(cached256.hosts.srv_peer_e11.projects.p256).toBeUndefined();

      // 2) Failure-path repro: oversized projectId (>128) or rootPath (>1024) must be filtered per-entry, not drop valid peers.
      clock += 60_000;
      remoteProjects = [
        { projectId: "ok_a", projectRootPath: "/opt/ok/a" },
        { projectId: "id_" + "z".repeat(126), projectRootPath: "/opt/oversized-id" },
        { projectId: "oversized_path", projectRootPath: "/" + "p".repeat(1024) },
        { projectId: "rel_path", projectRootPath: "relative/path" },
        { projectId: "archived_proj", projectRootPath: "/opt/archived", archivedAt: "2027-01-01T00:00:00Z" },
        { projectId: "ok_b", projectRootPath: "/opt/ok/b" },
      ];
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_local_e11",
        peers: [{ serverId: "srv_peer_e11" }],
        nowMs: clock,
        paseoHome: home,
      });
      const cachedFiltered = JSON.parse(await readFile(cachePath, "utf8"));
      expect(cachedFiltered.hosts.srv_peer_e11.projects).toEqual({
        ok_a: "/opt/ok/a",
        ok_b: "/opt/ok/b",
      });

      // 3) Malformed non-array projects payload must preserve prior cached peer projects instead of wiping to {}.
      clock += 60_000;
      remoteProjects = null;
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_local_e11",
        peers: [{ serverId: "srv_peer_e11" }],
        nowMs: clock,
        paseoHome: home,
      });
      const cachedAfterMalformed = JSON.parse(await readFile(cachePath, "utf8"));
      expect(cachedAfterMalformed.hosts.srv_peer_e11.projects).toEqual({
        ok_a: "/opt/ok/a",
        ok_b: "/opt/ok/b",
      });

      // 4) Normal-path control: valid entries + relative entry sync cleanly.
      clock += 60_000;
      remoteProjects = [
        { projectId: "ctrl_1", projectRootPath: "/opt/ctrl/1" },
        { projectId: "ctrl_rel", projectRootPath: "not/absolute" },
        { projectId: "ctrl_2", projectRootPath: "/opt/ctrl/2" },
      ];
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_local_e11",
        peers: [{ serverId: "srv_peer_e11" }],
        nowMs: clock,
        paseoHome: home,
      });
      const cachedControl = JSON.parse(await readFile(cachePath, "utf8"));
      expect(cachedControl.hosts.srv_peer_e11.projects).toEqual({
        ctrl_1: "/opt/ctrl/1",
        ctrl_2: "/opt/ctrl/2",
      });
    } finally {
      server.stop(true);
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("resourceLocks local-lock visibility & zero-path-leak", () => {
  const NOW = Date.parse("2027-01-02T05:00:00.000Z");

  test("parseResourceLockMetadata parses bare PID, JSON pid+startedAt, key-value PID, and rejects non-positive PIDs", () => {
    expect(parseResourceLockMetadata("4242\n", NOW)).toEqual({ pid: 4242, startedAtMs: null });
    expect(
      parseResourceLockMetadata(
        JSON.stringify({ pid: 7777, startedAt: "2027-01-02T04:58:00.000Z" }),
        NOW,
      ),
    ).toEqual({ pid: 7777, startedAtMs: Date.parse("2027-01-02T04:58:00.000Z") });
    expect(parseResourceLockMetadata("owner_pid=9001\n", NOW)).toEqual({ pid: 9001, startedAtMs: null });
    // Rejects PID 0 and negative PIDs so callers never signal a process group.
    expect(parseResourceLockMetadata("0", NOW)).toEqual({ pid: null, startedAtMs: null });
    expect(parseResourceLockMetadata(JSON.stringify({ pid: -1 }), NOW)).toEqual({ pid: null, startedAtMs: null });
    expect(parseResourceLockMetadata("", NOW)).toEqual({ pid: null, startedAtMs: null });
  });

  test("inspects active lockfiles/dirs, stale dead-PID locks (without mutating), missing/unreadable paths, and never leaks paths across snapshots or tool output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-resource-locks-"));
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    try {
      await mkdir(join(dir, "worktrees"), { recursive: true });
      const livePids = new Set([11111, 22222]);
      const isPidAlive = (pid: number) => livePids.has(pid);

      const activeJsonPath = join(dir, "sim.lock");
      await writeFile(
        activeJsonPath,
        JSON.stringify({ pid: 11111, startedAt: new Date(NOW - 125_000).toISOString() }),
        "utf8",
      );

      const activeDirPath = join(dir, "ide.lock.d");
      await mkdir(activeDirPath, { recursive: true });
      await writeFile(join(activeDirPath, "pid"), "22222\n", "utf8");

      const bareMarkerDir = join(dir, "bare.lock.d");
      await mkdir(bareMarkerDir, { recursive: true });

      const staleFilePath = join(dir, "stale.lock");
      await writeFile(staleFilePath, "99999\n", "utf8");

      const staleDirPath = join(dir, "stale-dir.lock.d");
      await mkdir(staleDirPath, { recursive: true });
      await writeFile(
        join(staleDirPath, "lock.json"),
        JSON.stringify({ pid: 88888, startedAt: new Date(NOW - 600_000).toISOString() }),
        "utf8",
      );

      const missingPath = join(dir, "absent.lock");

      const symlinkTarget = join(dir, "real-target.txt");
      await writeFile(symlinkTarget, "11111\n", "utf8");
      const symlinkLockPath = join(dir, "symlink.lock");
      await symlink(symlinkTarget, symlinkLockPath);

      const oversizedPath = join(dir, "huge.lock");
      await writeFile(oversizedPath, JSON.stringify({ pad: "x".repeat(18 * 1024), pid: 99999 }), "utf8");

      const midSizeStaleJsonPath = join(dir, "mid-stale.lock");
      await writeFile(
        midSizeStaleJsonPath,
        JSON.stringify({ pad: "p".repeat(10 * 1024), pid: 99999 }),
        "utf8",
      );

      const unreadablePath = join(dir, "no-read.lock");
      await writeFile(unreadablePath, "11111\n", "utf8");
      const canTestChmod = process.getuid?.() !== 0;
      if (canTestChmod) {
        await chmod(unreadablePath, 0o000);
      }

      const probed = await probeResourceLocks(
        [
          { name: "ios-simulator", path: "~/sim.lock" },
          { name: "ide-build", path: activeDirPath },
          { name: "bare-dir-lock", path: bareMarkerDir },
          { name: "stale-file", path: staleFilePath },
          { name: "stale-dir", path: staleDirPath },
          { name: "mid-stale-json", path: midSizeStaleJsonPath },
          { name: "absent-lock", path: missingPath },
          { name: "symlink-lock", path: symlinkLockPath },
          { name: "huge-lock", path: oversizedPath },
          ...(canTestChmod ? [{ name: "unreadable-lock", path: unreadablePath }] : []),
        ],
        { nowMs: NOW, homeOverride: dir, isPidAlive },
      );

      const byName = new Map(probed.map((item) => [item.name, item]));
      expect(byName.get("ios-simulator")).toEqual({ name: "ios-simulator", state: "busy", ageSeconds: 125 });
      expect(byName.get("ide-build")?.state).toBe("busy");
      expect(byName.get("ide-build")?.ageSeconds).toBeGreaterThanOrEqual(0);
      expect(byName.get("bare-dir-lock")?.state).toBe("busy");
      expect(byName.get("stale-file")).toEqual({ name: "stale-file", state: "idle", ageSeconds: null });
      expect(byName.get("stale-dir")).toEqual({ name: "stale-dir", state: "idle", ageSeconds: null });
      // Complete read up to 16 KiB parses dead PID cleanly as idle; >16 KiB fails closed as unreadable (never false busy).
      expect(byName.get("mid-stale-json")).toEqual({ name: "mid-stale-json", state: "idle", ageSeconds: null });
      expect(byName.get("absent-lock")).toEqual({ name: "absent-lock", state: "idle", ageSeconds: null });
      expect(byName.get("symlink-lock")).toEqual({ name: "symlink-lock", state: "unreadable", ageSeconds: null });
      expect(byName.get("huge-lock")).toEqual({ name: "huge-lock", state: "unreadable", ageSeconds: null });
      if (canTestChmod) {
        expect(byName.get("unreadable-lock")).toEqual({ name: "unreadable-lock", state: "unreadable", ageSeconds: null });
      }

      // Strictly read-only: stale locks MUST still exist untouched on disk.
      expect(await readFile(staleFilePath, "utf8")).toBe("99999\n");
      expect((await stat(staleDirPath)).isDirectory()).toBe(true);

      // Zero-budget timeout aborts promptly and returns unreadable without hanging or checking PID.
      let pidCheckedAfterTimeout = false;
      const timedOut = await probeResourceLocks(
        [{ name: "timeout-lock", path: activeDirPath }],
        {
          nowMs: NOW,
          homeOverride: dir,
          timeoutMs: 0,
          isPidAlive: () => {
            pidCheckedAfterTimeout = true;
            return true;
          },
        },
      );
      expect(timedOut).toEqual([{ name: "timeout-lock", state: "unreadable", ageSeconds: null }]);
      expect(pidCheckedAfterTimeout).toBe(false);

      // End-to-end: collectLocalHostHealth + get_cluster_routing_status surfaces busy/unreadable locks,
      // does NOT fail closed host readiness, and leaks zero filesystem paths.
      const cfg = parseSmartRouterConfig({
        cluster: {
          maxCpuBusyPct: 100,
          minAvailableMemoryGiB: 0.5,
          minFreeDiskGiB: 1,
          resourceLocks: [
            { name: "ios-simulator", path: "~/sim.lock" },
            { name: "stale-file", path: staleFilePath },
            { name: "symlink-lock", path: symlinkLockPath },
          ],
        },
      });
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const fakePaseo = {
        hosts: { list: async () => ({ self: { serverId: "srv-lock-test", label: "Build Node" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [] }) },
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, enabled: true }],
          }),
        },
      };
      try {
        const collector = new ClusterHealthCollector();
        const health = await collector.collectLocalHostHealth({
          paseo: fakePaseo as never,
          config: cfg,
          usageCache: cache,
          cooldownStore,
          nowMs: NOW,
          homeOverride: dir,
          isPidAlive,
        });
        // Live host CPU/memory pressure may vary under parallel test load, so assert worktree readiness
        // and that busy/unreadable resource locks never degrade host state or leak into host faults.
        expect(health.worktree?.status).toBe("ready");
        expect(health.state).not.toBe("degraded");
        expect(health.reason).not.toContain("lock");
        expect(health.resourceLocks).toEqual([
          { name: "ios-simulator", state: "busy", ageSeconds: 125 },
          { name: "stale-file", state: "idle", ageSeconds: null },
          { name: "symlink-lock", state: "unreadable", ageSeconds: null },
        ]);
        const readyWithLocks = { ...health, state: "ready" as const, eligibleForOffload: true };
        expect(
          recommendClusterHost({
            hosts: [readyWithLocks],
            selfServerId: readyWithLocks.serverId,
            workload: "heavy_non_claude",
          }).recommendedServerId,
        ).toBe(readyWithLocks.serverId);
        const serializedHealth = JSON.stringify(health);
        expect(serializedHealth).not.toContain(dir);
        expect(serializedHealth).not.toContain("sim.lock");
        expect(serializedHealth).not.toContain("symlink.lock");

        const tool = createClusterRoutingTool({
          getConfig: () => cfg,
          usageCache: cache,
          cooldownStore,
          clusterHealth: {
            collectClusterStatus: async () => ({
              generatedAt: new Date(NOW).toISOString(),
              selfServerId: health.serverId,
              hosts: [health],
              recommendations: {
                heavyNonClaude: recommendClusterHost({
                  hosts: [health],
                  selfServerId: health.serverId,
                  workload: "heavy_non_claude",
                }),
                lightweight: recommendClusterHost({
                  hosts: [health],
                  selfServerId: health.serverId,
                  workload: "lightweight",
                }),
                claudeOnly: recommendClusterHost({
                  hosts: [health],
                  selfServerId: health.serverId,
                  workload: "claude_only",
                }),
              },
            }),
          } as unknown as ClusterHealthCollector,
        });
        const toolRes = await tool.execute({ workload: "heavy_non_claude" }, { paseo: fakePaseo as never } as never);
        expect(toolRes.text).toContain("locks: ios-simulator (busy, 125s), symlink-lock (unreadable)");
        expect(toolRes.text).not.toContain("stale-file");
        expect(toolRes.text).not.toContain(dir);
        expect(JSON.stringify(toolRes.structuredContent)).not.toContain(dir);
        expect(JSON.stringify(toolRes.structuredContent)).not.toContain("sim.lock");

        // Usage source (`list_profiles`) also surfaces busy locks cleanly without leaking raw paths.
        const usageSource = createSmartRouterUsageSource({
          getConfig: () => cfg,
          usageCache: cache,
          cooldownStore,
          clusterHealth: {
            peekClusterStatus: () => ({
              generatedAt: new Date(NOW).toISOString(),
              selfServerId: health.serverId,
              hosts: [readyWithLocks],
              recommendations: {
                heavyNonClaude: recommendClusterHost({
                  hosts: [readyWithLocks],
                  selfServerId: readyWithLocks.serverId,
                  workload: "heavy_non_claude",
                }),
                lightweight: recommendClusterHost({
                  hosts: [readyWithLocks],
                  selfServerId: readyWithLocks.serverId,
                  workload: "lightweight",
                }),
                claudeOnly: recommendClusterHost({
                  hosts: [readyWithLocks],
                  selfServerId: readyWithLocks.serverId,
                  workload: "claude_only",
                }),
              },
            }),
            peekClusterAgeMs: () => 500,
            isClusterStale: () => false,
          } as unknown as ClusterHealthCollector,
          now: () => NOW,
        });
        const usageReport = await usageSource.fetch({ kind: "host-summary" });
        const hostDetail = usageReport.details?.find((d) => d.id.startsWith("cluster-host:"));
        expect(hostDetail?.value).toContain("[locks:ios-simulator]");
        expect(hostDetail?.value).not.toContain(dir);
        expect(hostDetail?.value).not.toContain("sim.lock");
      } finally {
        cache.dispose();
        cooldownStore.dispose();
        if (canTestChmod) {
          await chmod(unreadablePath, 0o600).catch(() => {});
        }
      }

      // Wire schema strips path/email names, extra path properties, and non-busy ageSeconds.
      const syntheticEmail = ["acct", "host.invalid"].join("@");
      const parsedWire = hostHealthSnapshotSchema.parse({
        serverId: "srv-peer",
        label: "Peer",
        online: true,
        sampledAt: new Date(NOW).toISOString(),
        state: "ready",
        reason: "ok",
        resourceLocks: [
          { name: "ios-simulator", state: "busy", ageSeconds: 42, path: "/opt/leak/sim.lock" },
          { name: "/opt/test/secret.lock", state: "busy", ageSeconds: 10 },
          { name: syntheticEmail, state: "busy", ageSeconds: 10 },
          { name: "idle-lock", state: "idle", ageSeconds: 99 },
        ],
      });
      expect(parsedWire.resourceLocks).toEqual([
        { name: "ios-simulator", state: "busy", ageSeconds: 42 },
        { name: "idle-lock", state: "idle", ageSeconds: null },
      ]);
      expect(JSON.stringify(parsedWire)).not.toContain("/opt/leak");
      expect(JSON.stringify(parsedWire)).not.toContain("secret.lock");
      expect(JSON.stringify(parsedWire)).not.toContain("host.invalid");

      // Backward compatibility: legacy config with maxRunningAgents parses cleanly alongside configs omitting it.
      const legacyCfg = parseSmartRouterConfig({ cluster: { maxRunningAgents: 4 } });
      expect(legacyCfg.cluster.maxRunningAgents).toBe(4);
      expect(legacyCfg.cluster.resourceLocks).toEqual([]);
      const modernCfg = parseSmartRouterConfig({ cluster: { maxCpuBusyPct: 80 } });
      expect(modernCfg.cluster.maxRunningAgents).toBeUndefined();
      expect(modernCfg.cluster.resourceLocks).toEqual([]);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("distinguishes idle vs actively held 0-byte flock() lockfiles while preserving PID and non-empty marker locks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-flock-locks-"));
    const holdFlock = async (lockPath: string, mode: "LOCK_EX" | "LOCK_SH") => {
      const child = spawn(
        "python3",
        [
          "-c",
          [
            "import fcntl, sys",
            "fh = open(sys.argv[1], 'a+')",
            `fcntl.flock(fh.fileno(), fcntl.${mode})`,
            "sys.stdout.write('LOCKED\\n')",
            "sys.stdout.flush()",
            "sys.stdin.read()",
          ].join("\n"),
          lockPath,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      await new Promise<void>((resolve, reject) => {
        let out = "";
        let err = "";
        const onExit = (code: number | null) =>
          reject(new Error(`lock holder exited before locking (code=${code}): ${err}`));
        child.once("error", reject);
        child.once("exit", onExit);
        child.stderr?.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("LOCKED\n")) {
            child.off("exit", onExit);
            resolve();
          }
        });
      });
      return async () => {
        const exited = new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          child.once("exit", () => resolve());
        });
        child.stdin?.end();
        await exited;
      };
    };

    try {
      const emptyFlockPath = join(dir, ".ledger.lock");
      await writeFile(emptyFlockPath, "", "utf8");

      const whitespaceFlockPath = join(dir, ".blank.lock");
      await writeFile(whitespaceFlockPath, "   \n", "utf8");

      const nonEmptyMarkerPath = join(dir, "opaque-marker.lock");
      await writeFile(nonEmptyMarkerPath, "locked-by-job\n", "utf8");

      const livePidPath = join(dir, "live-pid.lock");
      await writeFile(livePidPath, `${process.pid}\n`, "utf8");

      // Unheld persistent 0-byte (and whitespace-only) flock files must report idle, not permanent busy.
      const unheld = await probeResourceLocks(
        [
          { name: "workflow-ledger", path: emptyFlockPath },
          { name: "blank-lock", path: whitespaceFlockPath },
          { name: "opaque-marker", path: nonEmptyMarkerPath },
          { name: "live-pid", path: livePidPath },
        ],
        { nowMs: NOW, homeOverride: dir },
      );
      const unheldByName = new Map(unheld.map((item) => [item.name, item]));
      expect(unheldByName.get("workflow-ledger")).toEqual({
        name: "workflow-ledger",
        state: "idle",
        ageSeconds: null,
      });
      expect(unheldByName.get("blank-lock")).toEqual({
        name: "blank-lock",
        state: "idle",
        ageSeconds: null,
      });
      expect(unheldByName.get("opaque-marker")?.state).toBe("busy");
      expect(unheldByName.get("live-pid")?.state).toBe("busy");

      // Active exclusive flock() holder must report busy, then return to idle immediately on release.
      const releaseEx = await holdFlock(emptyFlockPath, "LOCK_EX");
      try {
        const heldEx = await probeResourceLocks(
          [{ name: "workflow-ledger", path: emptyFlockPath }],
          { nowMs: NOW, homeOverride: dir },
        );
        expect(heldEx).toEqual([{ name: "workflow-ledger", state: "busy", ageSeconds: null }]);
      } finally {
        await releaseEx();
      }

      const afterEx = await probeResourceLocks(
        [{ name: "workflow-ledger", path: emptyFlockPath }],
        { nowMs: NOW, homeOverride: dir },
      );
      expect(afterEx).toEqual([{ name: "workflow-ledger", state: "idle", ageSeconds: null }]);

      // Active shared flock() holder also blocks exclusive writers and must report busy until released.
      const releaseSh = await holdFlock(emptyFlockPath, "LOCK_SH");
      try {
        const heldSh = await probeResourceLocks(
          [{ name: "workflow-ledger", path: emptyFlockPath }],
          { nowMs: NOW, homeOverride: dir },
        );
        expect(heldSh).toEqual([{ name: "workflow-ledger", state: "busy", ageSeconds: null }]);
      } finally {
        await releaseSh();
      }

      const afterSh = await probeResourceLocks(
        [{ name: "workflow-ledger", path: emptyFlockPath }],
        { nowMs: NOW, homeOverride: dir },
      );
      expect(afterSh).toEqual([{ name: "workflow-ledger", state: "idle", ageSeconds: null }]);

      // Fail-closed: advisory probe errors or unsupported-OS results report unreadable rather than false idle/busy.
      const unreadableProbe = await probeResourceLocks(
        [{ name: "workflow-ledger", path: emptyFlockPath }],
        {
          nowMs: NOW,
          homeOverride: dir,
          probeAdvisoryLock: async () => "unreadable",
        },
      );
      expect(unreadableProbe).toEqual([{ name: "workflow-ledger", state: "unreadable", ageSeconds: null }]);

      const throwingProbe = await probeResourceLocks(
        [{ name: "workflow-ledger", path: emptyFlockPath }],
        {
          nowMs: NOW,
          homeOverride: dir,
          probeAdvisoryLock: async () => {
            throw new Error("probe failed");
          },
        },
      );
      expect(throwingProbe).toEqual([{ name: "workflow-ledger", state: "unreadable", ageSeconds: null }]);

      // File unlinked between read and advisory probe resolves cleanly to idle.
      const vanishedProbe = await probeResourceLocks(
        [{ name: "workflow-ledger", path: emptyFlockPath }],
        {
          nowMs: NOW,
          homeOverride: dir,
          probeAdvisoryLock: async () => "missing",
        },
      );
      expect(vanishedProbe).toEqual([{ name: "workflow-ledger", state: "idle", ageSeconds: null }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parses Linux /proc/locks active FLOCK/POSIX/OFDLCK entries, ignores waiters and leases, and decodes extended device numbers", () => {
    const makeLinuxDev = (major: bigint, minor: bigint) =>
      ((major & 0xfffn) << 8n) |
      ((major & ~0xfffn) << 32n) |
      (minor & 0xffn) |
      ((minor & ~0xffn) << 12n);

    const stdDev = makeLinuxDev(8n, 1n);
    const extDev = makeLinuxDev(0x103n, 0x12cn);
    expect(decodeLinuxDeviceNumbers(stdDev)).toEqual({ major: 8n, minor: 1n });
    expect(decodeLinuxDeviceNumbers(extDev)).toEqual({ major: 0x103n, minor: 0x12cn });

    const sample = [
      "1: FLOCK  ADVISORY  WRITE 12345 08:01:123456 0 EOF",
      "1: -> FLOCK  ADVISORY  WRITE 12346 08:01:999999 0 EOF",
      "2: POSIX  ADVISORY  WRITE 23456 103:12c:789012 0 EOF",
      "3: OFDLCK ADVISORY  READ  -1 00:2a:444444 0 EOF",
      "4: LEASE  ACTIVE    WRITE 34567 08:01:555555 0 EOF",
    ].join("\n");

    expect(isInodeLockedInProcLocks(sample, stdDev, 123456n)).toBe(true);
    expect(isInodeLockedInProcLocks(sample, extDev, 789012n)).toBe(true);
    expect(isInodeLockedInProcLocks(sample, makeLinuxDev(0n, 0x2an), 444444n)).toBe(true);
    // Blocked waiter rows and file leases must not count as active resource locks.
    expect(isInodeLockedInProcLocks(sample, stdDev, 999999n)).toBe(false);
    expect(isInodeLockedInProcLocks(sample, stdDev, 555555n)).toBe(false);
    expect(isInodeLockedInProcLocks(sample, stdDev, 111111n)).toBe(false);

    // Fail-closed Linux invariants: btrfs subvolume dev mismatch (0:29 vs 00:26) and nested PID namespaces.
    const initNsStatus = "Name:\tnode\nPid:\t1234\nNSpid:\t1234\n";
    const nestedNsStatus = "Name:\tnode\nPid:\t42\nNSpid:\t9876\t42\n";
    expect(isNestedLinuxPidNamespace(initNsStatus)).toBe(false);
    expect(isNestedLinuxPidNamespace(nestedNsStatus)).toBe(true);
    expect(isNestedLinuxPidNamespace("Name:\tnode\nPid:\t1\n")).toBeNull();

    const btrfsSubvolDev = makeLinuxDev(0n, 0x29n);
    const btrfsLocks = "3: FLOCK  ADVISORY  WRITE 63 00:26:1380757 0 EOF\n";
    expect(classifyLinuxProcLocks(btrfsLocks, btrfsSubvolDev, 1380757n, initNsStatus)).toBe("unreadable");
    // An exact (dev, ino) match still wins as busy even if another filesystem shares the inode number.
    const collidingLocks = `${btrfsLocks}4: FLOCK  ADVISORY  WRITE 64 00:29:1380757 0 EOF\n`;
    expect(classifyLinuxProcLocks(collidingLocks, btrfsSubvolDev, 1380757n, initNsStatus)).toBe("busy");

    // In a nested PID namespace, visible matching rows stay busy, while absent rows fail closed as unreadable.
    expect(classifyLinuxProcLocks(sample, stdDev, 123456n, nestedNsStatus)).toBe("busy");
    expect(classifyLinuxProcLocks(sample, stdDev, 111111n, nestedNsStatus)).toBe("unreadable");
    expect(classifyLinuxProcLocks(sample, stdDev, 111111n, "Name:\tnode\n")).toBe("unreadable");
    expect(classifyLinuxProcLocks(sample, stdDev, 111111n, initNsStatus)).toBe("idle");
  });
});
