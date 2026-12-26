import { describe, expect, test } from "bun:test";
import {
  clusterRecommendationSchema,
  parseBusyProcessLines,
  recommendClusterHost,
  type HostHealthSnapshot,
} from "./cluster";

function makeHost(overrides: Partial<HostHealthSnapshot>): HostHealthSnapshot {
  return {
    serverId: "srv_a",
    label: "Host A",
    isSelf: true,
    online: true,
    sampledAt: "2026-12-15T00:00:00Z",
    state: "ready",
    reason: "空闲可用",
    hostRole: "interactive",
    preferredForHeavy: false,
    hostNote: "",
    cpuCores: 10,
    loadAvg1m: 1.5,
    cpuBusyPct: 15,
    totalMemoryGiB: 16,
    availableMemoryGiB: 6.5,
    freeDiskGiB: 40,
    runningAgents: 1,
    maxRunningAgents: 4,
    busyProcessMatches: [],
    availableProviders: ["claude", "codex", "better-paseo-antigravity"],
    availableFamilies: ["claude", "codex", "better-paseo-antigravity"],
    disabledFamilies: [],
    providerFamilies: {},
    eligibleForOffload: true,
    telemetrySource: "smart_router_rpc",
    ...overrides,
  };
}

describe("recommendClusterHost", () => {
  const interactiveSelf = makeHost({
    serverId: "srv_interactive",
    label: "Interactive Host",
    isSelf: true,
    hostRole: "interactive",
    preferredForHeavy: false,
  });

  const computePeer = makeHost({
    serverId: "srv_compute",
    label: "Compute Node",
    isSelf: false,
    hostRole: "compute",
    preferredForHeavy: true,
    cpuCores: 12,
    cpuBusyPct: 10,
    totalMemoryGiB: 32,
    availableMemoryGiB: 24,
    runningAgents: 0,
    maxRunningAgents: 2,
    availableProviders: ["better-paseo-antigravity", "codex-alt"],
    availableFamilies: ["better-paseo-antigravity", "codex"],
  });

  test("offloads heavy_non_claude workloads to ready preferred compute peer", () => {
    const rec = recommendClusterHost({
      hosts: [interactiveSelf, computePeer],
      selfServerId: interactiveSelf.serverId,
      workload: "heavy_non_claude",
    });

    expect(rec.recommendedServerId).toBe("srv_compute");
    expect(rec.fallbackToSelf).toBe(false);
  });

  test("falls back to interactive host when compute peer is busy with CI process", () => {
    const busyCompute = makeHost({
      ...computePeer,
      state: "busy_process",
      reason: "繁忙进程占用（Runner\\.Worker）",
      busyProcessMatches: ["Runner\\.Worker"],
      eligibleForOffload: false,
    });

    const rec = recommendClusterHost({
      hosts: [interactiveSelf, busyCompute],
      selfServerId: interactiveSelf.serverId,
      workload: "heavy_non_claude",
    });

    expect(rec.recommendedServerId).toBe("srv_interactive");
    expect(rec.fallbackToSelf).toBe(true);
  });

  test("falls back to interactive host when compute peer is offline", () => {
    const offlineCompute = makeHost({
      ...computePeer,
      online: false,
      state: "offline",
      reason: "离线",
      eligibleForOffload: false,
      availableProviders: [],
      availableFamilies: [],
    });

    const rec = recommendClusterHost({
      hosts: [interactiveSelf, offlineCompute],
      selfServerId: interactiveSelf.serverId,
      workload: "heavy_non_claude",
    });

    expect(rec.recommendedServerId).toBe("srv_interactive");
    expect(rec.fallbackToSelf).toBe(true);
  });

  test("keeps claude_only workloads strictly on hosts with Claude ready", () => {
    const rec = recommendClusterHost({
      hosts: [interactiveSelf, computePeer],
      selfServerId: interactiveSelf.serverId,
      workload: "claude_only",
    });

    expect(rec.recommendedServerId).toBe("srv_interactive");
  });

  test("keeps lightweight workloads on interactive self when self is ready", () => {
    const rec = recommendClusterHost({
      hosts: [interactiveSelf, computePeer],
      selfServerId: interactiveSelf.serverId,
      workload: "lightweight",
    });

    expect(rec.recommendedServerId).toBe("srv_interactive");
  });

  test("honors requiredBaseFamily when compute peer lacks that provider family", () => {
    const agyOnlyCompute = makeHost({
      ...computePeer,
      availableProviders: ["better-paseo-antigravity"],
      availableFamilies: ["better-paseo-antigravity"],
    });

    const rec = recommendClusterHost({
      hosts: [interactiveSelf, agyOnlyCompute],
      selfServerId: interactiveSelf.serverId,
      workload: "heavy_non_claude",
      requiredBaseFamily: "codex",
    });

    expect(rec.recommendedServerId).toBe("srv_interactive");
  });

  test("returns null when no online host has required family or capabilities are empty", () => {
    const emptyHost = makeHost({
      serverId: "srv_empty",
      label: "Empty Host",
      isSelf: true,
      availableProviders: [],
      availableFamilies: [],
    });

    const claudeRec = recommendClusterHost({
      hosts: [emptyHost, computePeer],
      selfServerId: emptyHost.serverId,
      workload: "claude_only",
    });
    expect(claudeRec.recommendedServerId).toBeNull();

    const codexRec = recommendClusterHost({
      hosts: [emptyHost],
      selfServerId: emptyHost.serverId,
      workload: "heavy_non_claude",
      requiredBaseFamily: "codex",
    });
    expect(codexRec.recommendedServerId).toBeNull();
  });

  test("parseBusyProcessLines preserves regex quantifiers with commas and flags invalid regexes", () => {
    const parsed = parseBusyProcessLines("build[0-9]{1,3}\nRunner\\.Worker\n[broken");
    expect(parsed.patterns).toEqual(["build[0-9]{1,3}", "Runner\\.Worker"]);
    expect(parsed.invalid).toEqual(["[broken"]);
  });

  test("Defect 2: returns null instead of recommending a busy_process host matching requiredBaseFamily or requiredProvider", () => {
    const selfWithoutCodex = makeHost({
      ...interactiveSelf,
      availableProviders: ["claude"],
      availableFamilies: ["claude"],
    });
    const busyCodexPeer = makeHost({
      ...computePeer,
      state: "busy_process",
      reason: "繁忙进程占用（Runner\\.Worker）",
      busyProcessMatches: ["Runner\\.Worker"],
      eligibleForOffload: false,
      availableProviders: ["codex-work"],
      availableFamilies: ["codex"],
    });

    const byFamily = recommendClusterHost({
      hosts: [selfWithoutCodex, busyCodexPeer],
      selfServerId: selfWithoutCodex.serverId,
      workload: "heavy_non_claude",
      requiredBaseFamily: "codex",
    });
    expect(byFamily.recommendedServerId).toBeNull();
    expect(byFamily.recommendedLabel).toBeNull();
    expect(byFamily.fallbackToSelf).toBe(false);
    expect(byFamily.reason).toContain("繁忙");
    expect(clusterRecommendationSchema.safeParse(byFamily).success).toBe(true);

    const byProvider = recommendClusterHost({
      hosts: [selfWithoutCodex, busyCodexPeer],
      selfServerId: selfWithoutCodex.serverId,
      workload: "heavy_non_claude",
      requiredProvider: "codex-work",
    });
    expect(byProvider.recommendedServerId).toBeNull();
    expect(byProvider.fallbackToSelf).toBe(false);
    expect(byProvider.reason).toContain("繁忙");
  });

  test("Defect 2: returns null across all workloads when every online host is non-ready", () => {
    const busySelf = makeHost({
      ...interactiveSelf,
      state: "busy_process",
      reason: "繁忙进程占用（xcodebuild）",
      busyProcessMatches: ["xcodebuild"],
      eligibleForOffload: false,
    });
    const pressuredPeer = makeHost({
      ...computePeer,
      state: "resource_pressure",
      reason: "CPU 负载 95% ≥ 75%",
      eligibleForOffload: false,
    });

    const heavy = recommendClusterHost({
      hosts: [busySelf, pressuredPeer],
      selfServerId: busySelf.serverId,
      workload: "heavy_non_claude",
    });
    expect(heavy.recommendedServerId).toBeNull();
    expect(heavy.fallbackToSelf).toBe(false);

    const light = recommendClusterHost({
      hosts: [busySelf, pressuredPeer],
      selfServerId: busySelf.serverId,
      workload: "lightweight",
    });
    expect(light.recommendedServerId).toBeNull();
    expect(light.fallbackToSelf).toBe(false);

    const claude = recommendClusterHost({
      hosts: [busySelf, pressuredPeer],
      selfServerId: busySelf.serverId,
      workload: "claude_only",
    });
    expect(claude.recommendedServerId).toBeNull();
    expect(claude.fallbackToSelf).toBe(false);
  });

  test("Defect 1 & 2: never recommends a host whose disabledFamilies forbids the required family and bounds reason length", () => {
    const claudeDisabledHost = makeHost({
      ...computePeer,
      label: "A".repeat(120),
      availableProviders: ["claude", "codex"],
      availableFamilies: ["claude", "codex"],
      ...({ disabledFamilies: ["claude"] } as Partial<HostHealthSnapshot>),
    });
    const claudeDisabledSelf = makeHost({
      ...interactiveSelf,
      label: "B".repeat(120),
      state: "busy_process",
      reason: "R".repeat(220),
      availableProviders: ["claude", "codex"],
      availableFamilies: ["claude", "codex"],
      ...({ disabledFamilies: ["claude"] } as Partial<HostHealthSnapshot>),
    });

    const recClaude = recommendClusterHost({
      hosts: [claudeDisabledSelf, claudeDisabledHost],
      selfServerId: claudeDisabledSelf.serverId,
      workload: "claude_only",
    });
    expect(recClaude.recommendedServerId).toBeNull();
    expect(clusterRecommendationSchema.safeParse(recClaude).success).toBe(true);

    const recHeavyLong = recommendClusterHost({
      hosts: [
        claudeDisabledSelf,
        {
          ...claudeDisabledHost,
          state: "resource_pressure",
          reason: "P".repeat(220),
          eligibleForOffload: false,
        },
      ],
      selfServerId: claudeDisabledSelf.serverId,
      workload: "heavy_non_claude",
    });
    expect(recHeavyLong.recommendedServerId).toBeNull();
    expect(recHeavyLong.reason.length).toBeLessThanOrEqual(280);
    expect(clusterRecommendationSchema.safeParse(recHeavyLong).success).toBe(true);
  });

  test("rejects conflicting claude_only requirement, skips claude-only host for heavy_non_claude, and uses providerFamilies map", () => {
    const claudeOnlyReady = makeHost({
      ...interactiveSelf,
      availableProviders: ["claude"],
      availableFamilies: ["claude"],
      providerFamilies: { claude: "claude" },
    });
    const customAliasHost = makeHost({
      ...computePeer,
      availableProviders: ["corp-llm"],
      availableFamilies: ["claude"],
      disabledFamilies: ["claude"],
      providerFamilies: { "corp-llm": "claude" },
    });

    const conflict = recommendClusterHost({
      hosts: [claudeOnlyReady, computePeer],
      selfServerId: claudeOnlyReady.serverId,
      workload: "claude_only",
      requiredBaseFamily: "codex",
    });
    expect(conflict.recommendedServerId).toBeNull();
    expect(conflict.reason).toContain("冲突");

    const heavyNoNonClaude = recommendClusterHost({
      hosts: [claudeOnlyReady],
      selfServerId: claudeOnlyReady.serverId,
      workload: "heavy_non_claude",
    });
    expect(heavyNoNonClaude.recommendedServerId).toBeNull();

    const aliasBlocked = recommendClusterHost({
      hosts: [customAliasHost],
      selfServerId: customAliasHost.serverId,
      workload: "lightweight",
      requiredProvider: "corp-llm",
    });
    expect(aliasBlocked.recommendedServerId).toBeNull();

    // M3: heavy_non_claude rejects explicit Claude family or Claude alias requirement
    const heavyClaudeConflict = recommendClusterHost({
      hosts: [claudeOnlyReady, computePeer],
      selfServerId: claudeOnlyReady.serverId,
      workload: "heavy_non_claude",
      requiredBaseFamily: "claude",
    });
    expect(heavyClaudeConflict.recommendedServerId).toBeNull();
    expect(heavyClaudeConflict.reason).toContain("冲突");

    // L1: multiple ready Claude hosts do not falsely claim Claude is only on one host
    const secondClaudeReady = makeHost({
      ...computePeer,
      availableProviders: ["claude", "codex"],
      availableFamilies: ["claude", "codex"],
      providerFamilies: { claude: "claude", codex: "codex" },
    });
    const multiClaude = recommendClusterHost({
      hosts: [claudeOnlyReady, secondClaudeReady],
      selfServerId: claudeOnlyReady.serverId,
      workload: "claude_only",
    });
    expect(multiClaude.recommendedServerId).toBe(claudeOnlyReady.serverId);
    expect(multiClaude.reason).not.toContain("仅在");
  });

  test("CL-13: parseBusyProcessLines enforces 120-char length, 16-item cap, and rejects high-backtracking regexes", () => {
    const ok120 = "a".repeat(120);
    const over121 = "a".repeat(121);
    const parsed = parseBusyProcessLines(
      [
        ok120,
        over121,
        "(a+)+",
        "(a|aa)+",
        "([a-zA-Z]+)*$",
        "(.*a){20}",
        "(xcodebuild|swiftc).*release",
      ].join("\n"),
    );
    expect(parsed.patterns).toEqual([ok120, "(xcodebuild|swiftc).*release"]);
    expect(parsed.invalid).toEqual([over121, "(a+)+", "(a|aa)+", "([a-zA-Z]+)*$", "(.*a){20}"]);

    // 17 valid patterns: first 16 accepted, 17th flagged invalid so UI never silently drops rules
    const seventeen = Array.from({ length: 17 }, (_, i) => `worker-${i}`).join("\n");
    const capped = parseBusyProcessLines(seventeen);
    expect(capped.patterns).toHaveLength(16);
    expect(capped.invalid).toEqual(["worker-16"]);
  });
});
