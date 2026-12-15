import { describe, expect, test } from "bun:test";
import { recommendClusterHost, type HostHealthSnapshot } from "./cluster";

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
});
