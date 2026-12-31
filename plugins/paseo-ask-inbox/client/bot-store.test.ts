import { beforeEach, describe, expect, test } from "bun:test";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { summarizeBotRecord, type BotRecord, type HostBotsSnapshot } from "../shared/bots";
import {
  autoFollowBotKey,
  beginBotNavigation,
  commitBotNavigationTarget,
  computeCrossHostBotsState,
  invalidateBotNavigation,
  isCurrentBotNavigation,
  markHostBotsOffline,
  receiveHostBotsSnapshot,
  registerBotHost,
  resetBotStoreForTests,
} from "./bot-store";

function makeBot(id: string, name: string, primary = false, order = 0): BotRecord {
  return {
    id,
    name,
    primary,
    portrait: "diamond",
    color: "#EC9BAD",
    workspaceDir: "",
    workspaceId: `wks-${id}`,
    ruleFiles: [],
    injectRuleFiles: false,
    claudeAgent: null,
    instructions: "",
    projectMatch: [],
    agentConfig: null,
    mainAgentId: `agent-${id}`,
    sideTopicAgentIds: [],
    historyAgentIds: [],
    unreadByAgent: {},
    viewedAtByAgent: {},
    pendingRotation: null,
    order,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    archivedAtMs: null,
  };
}

function makeSnap(
  serverId: string,
  bots: readonly BotRecord[],
  revision = 1,
): HostBotsSnapshot {
  return {
    serverId,
    hostLabel: serverId,
    instanceId: `inst-${serverId}`,
    revision,
    generatedAtMs: 1_000 + revision,
    bots: bots.map((b) => summarizeBotRecord(b, `/data/${b.id}`)),
    archivedBots: [],
    legacyImport: { available: false, totalCount: 0, pendingCount: 0, importedCount: 0 },
    projectRules: [],
  };
}

function hostSummary(serverId: string, status: PluginHostSummary["status"] = "online"): PluginHostSummary {
  return { serverId, label: serverId, status } as PluginHostSummary;
}

describe("client bot-store multi-host isolation and navigation state machine", () => {
  let clockMs = 10_000;

  beforeEach(() => {
    clockMs = 10_000;
    resetBotStoreForTests(() => clockMs);
  });

  test("isolates two hosts with overlapping bot IDs, preserves dimmed cache on single-host offline, and distinguishes loading vs empty", () => {
    const hosts = [hostSummary("host-a", "online"), hostSummary("host-b", "online")];
    registerBotHost("host-a", 1, "Host A");
    registerBotHost("host-b", 1, "Host B");

    // Before first snapshot: loading=true, hasAnyBot=false.
    const initial = computeCrossHostBotsState(hosts);
    expect(initial.isLoading).toBe(true);
    expect(initial.hasAnyBot).toBe(false);

    // Both hosts settle with 0 bots: ready-empty (not loading).
    receiveHostBotsSnapshot(makeSnap("host-a", [], 1), 1);
    receiveHostBotsSnapshot(makeSnap("host-b", [], 1), 1);
    const empty = computeCrossHostBotsState(hosts);
    expect(empty.isLoading).toBe(false);
    expect(empty.hasAnyBot).toBe(false);

    // Both hosts return overlapping bot id "primary" plus host-unique bots -> zero collision or clobbering.
    receiveHostBotsSnapshot(
      makeSnap("host-a", [makeBot("primary", "MainBot", true, 0), makeBot("alpha", "Alpha", false, 1)], 2),
      1,
    );
    receiveHostBotsSnapshot(makeSnap("host-b", [makeBot("primary", "RemoteBot", false, 0)], 2), 1);

    const multi = computeCrossHostBotsState(hosts);
    expect(multi.bots.map((b) => b.key)).toEqual([
      "host-a:primary",
      "host-b:primary",
      "host-a:alpha",
    ]);
    expect(multi.selectedBotKey).toBe("host-a:primary");

    // Host B goes offline -> Host B tiles stay dimmed (`online: false, canMutate: false`) without affecting Host A.
    markHostBotsOffline("host-b", 1);
    const degraded = computeCrossHostBotsState([
      hostSummary("host-a", "online"),
      hostSummary("host-b", "offline"),
    ]);
    expect(degraded.bots).toHaveLength(3);
    expect(degraded.bots.find((b) => b.key === "host-a:primary")?.canMutate).toBe(true);
    expect(degraded.bots.find((b) => b.key === "host-b:primary")?.online).toBe(false);
    expect(degraded.bots.find((b) => b.key === "host-b:primary")?.canMutate).toBe(false);

    // Stale lower revision or stale registration is rejected.
    receiveHostBotsSnapshot(makeSnap("host-a", [], 1), 1);
    expect(computeCrossHostBotsState(hosts).bots.filter((b) => b.serverId === "host-a")).toHaveLength(2);
  });

  test("monotonic navSeq blocks rapid A->B->C stale completion and native tab switch invalidates in-flight Bot RPC", () => {
    const hosts = [hostSummary("host-a", "online")];
    receiveHostBotsSnapshot(
      makeSnap("host-a", [makeBot("primary", "MainBot", true, 0), makeBot("alpha", "Alpha", false, 1)], 1),
      1,
    );

    const seqB = beginBotNavigation("host-a:alpha", "host-a:agent-alpha");
    const seqC = beginBotNavigation("host-a:primary", "host-a:agent-primary");

    // Late resolution from B cannot hijack C.
    expect(isCurrentBotNavigation(seqB)).toBe(false);
    expect(isCurrentBotNavigation(seqC)).toBe(true);
    expect(commitBotNavigationTarget(seqB, "host-a:agent-alpha")).toBe(false);

    // During settle window, stale active-agent observation from previous tab (Alpha) must NOT snap back.
    clockMs += 100;
    expect(autoFollowBotKey("host-a:alpha", "host-a:agent-alpha")).toBe(false);
    expect(computeCrossHostBotsState(hosts).selectedBotKey).toBe("host-a:primary");

    // Observing target tab clears pendingNav; subsequent user tab switch to Alpha auto-follows immediately.
    expect(autoFollowBotKey("host-a:primary", "host-a:agent-primary")).toBe(false);
    clockMs += 100;
    expect(autoFollowBotKey("host-a:alpha", "host-a:agent-alpha")).toBe(true);
    expect(computeCrossHostBotsState(hosts).selectedBotKey).toBe("host-a:alpha");

    // Direct native tab switch invalidates an in-flight Bot RPC so late completion cannot hijack focus.
    const seqInFlight = beginBotNavigation("host-a:primary", "host-a:agent-primary");
    invalidateBotNavigation("host-a:alpha", "host-a:native-tab-c");
    expect(isCurrentBotNavigation(seqInFlight)).toBe(false);
    expect(commitBotNavigationTarget(seqInFlight, "host-a:agent-primary")).toBe(false);
    expect(computeCrossHostBotsState(hosts).selectedBotKey).toBe("host-a:alpha");
  });
});
