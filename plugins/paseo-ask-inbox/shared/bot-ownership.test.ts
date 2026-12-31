import { describe, expect, test } from "bun:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import {
  BOT_COLOR_SWATCHES,
  BOT_PORTRAIT_SHAPES,
  buildBotPortraitSvg,
  summarizeBotRecord,
  type BotRecord,
  type HostBotsSnapshot,
} from "./bots";
import {
  buildCrossHostBotList,
  buildWorkspaceOwnershipIndex,
  resolveAgentOwnerBotKey,
  resolveWorkspaceOwnerBot,
} from "./bot-ownership";
import type { ProjectGroupRule } from "./settings";

function makeBotRecord(overrides: Partial<BotRecord> & { id: string; name: string }): BotRecord {
  return {
    id: overrides.id,
    name: overrides.name,
    primary: overrides.primary ?? false,
    portrait: overrides.portrait ?? "bean",
    color: overrides.color ?? "#83CBAC",
    workspaceDir: overrides.workspaceDir ?? "",
    workspaceId: overrides.workspaceId ?? null,
    ruleFiles: overrides.ruleFiles ?? [],
    injectRuleFiles: overrides.injectRuleFiles ?? false,
    claudeAgent: overrides.claudeAgent ?? null,
    instructions: overrides.instructions ?? "",
    projectMatch: overrides.projectMatch ?? [],
    agentConfig: overrides.agentConfig ?? null,
    mainAgentId: overrides.mainAgentId ?? null,
    sideTopicAgentIds: overrides.sideTopicAgentIds ?? [],
    historyAgentIds: overrides.historyAgentIds ?? [],
    unreadByAgent: overrides.unreadByAgent ?? {},
    viewedAtByAgent: overrides.viewedAtByAgent ?? {},
    pendingRotation: overrides.pendingRotation ?? null,
    order: overrides.order ?? 0,
    createdAtMs: overrides.createdAtMs ?? 1_000,
    updatedAtMs: overrides.updatedAtMs ?? 1_000,
    archivedAtMs: overrides.archivedAtMs ?? null,
  };
}

function makeSnapshot(
  serverId: string,
  bots: readonly BotRecord[],
  projectRules: readonly ProjectGroupRule[] = [],
): HostBotsSnapshot {
  return {
    serverId,
    hostLabel: serverId,
    revision: 1,
    generatedAtMs: 1_000,
    bots: bots.map((b) => summarizeBotRecord(b, b.workspaceDir || `/data/bots/${b.id}`)),
    archivedBots: [],
    legacyImport: { available: false, totalCount: 0, pendingCount: 0, importedCount: 0 },
    projectRules: [...projectRules],
  };
}

describe("bot portrait SVGs", () => {
  test("every built-in portrait shape and pastel swatch passes Paseo SVG icon validation", () => {
    for (const shape of BOT_PORTRAIT_SHAPES) {
      for (const swatch of BOT_COLOR_SWATCHES) {
        const svg = buildBotPortraitSvg(shape, swatch);
        expect(findSvgIconProblem(svg)).toBeNull();
        expect(svg).toContain(swatch);
      }
    }
  });
});

describe("cross-host Bot-to-Workspace ownership", () => {
  const mainBot = makeBotRecord({
    id: "primary",
    name: "MainBot",
    primary: true,
    workspaceId: "wks-main-bot",
    workspaceDir: "/home/user/.paseo/plugin-data/paseo-ask-inbox/bots/primary/workspace",
    mainAgentId: "agent-main-bot",
    sideTopicAgentIds: ["agent-main-topic-1"],
    order: 0,
  });

  const alphaBot = makeBotRecord({
    id: "alpha",
    name: "Alpha",
    primary: false,
    workspaceId: "wks-alpha-bot",
    workspaceDir: "/home/user/.paseo/plugin-data/paseo-ask-inbox/bots/alpha/workspace",
    mainAgentId: "agent-alpha-main",
    sideTopicAgentIds: ["agent-alpha-topic-1"],
    order: 1,
  });

  const rules: ProjectGroupRule[] = [
    {
      key: "alpha",
      label: "Alpha",
      order: 10,
      repoNames: ["alpha-app"],
      pathFragments: ["/work/alpha-app"],
      keywords: [],
      matchPrimaryBot: false,
      botMatch: "Alpha",
    },
    {
      key: "notes",
      label: "Notes",
      order: 20,
      repoNames: ["notes"],
      pathFragments: ["/work/notes"],
      keywords: [],
      matchPrimaryBot: true,
    },
  ];

  test("resolves container exclusion, cross-host parent lineage, project rules, repo match, and primary fallback", () => {
    const bots = buildCrossHostBotList([
      {
        serverId: "host-a",
        hostLabel: "Host A",
        online: true,
        canMutate: true,
        snapshot: makeSnapshot("host-a", [alphaBot, mainBot], rules),
      },
      {
        serverId: "host-b",
        hostLabel: "Host B",
        online: true,
        canMutate: true,
        snapshot: makeSnapshot("host-b", [], []),
      },
    ]);

    expect(bots.map((b) => b.key)).toEqual(["host-a:primary", "host-a:alpha"]);

    const index = buildWorkspaceOwnershipIndex({
      bots,
      agents: [
        {
          hostId: "host-b",
          id: "remote-task-1",
          workspaceId: "wks-remote-spawned-by-alpha-topic",
          labels: {
            "paseo.parent-server-id": "host-a",
            "paseo.parent-agent-id": "agent-alpha-topic-1",
          },
        },
        {
          hostId: "host-b",
          id: "remote-grandchild",
          workspaceId: "wks-remote-grandchild",
          parentAgentId: "remote-task-1",
        },
      ],
      rulesByHost: new Map([["host-a", rules]]),
    });

    // Container workspaces are recognized and excluded from the bottom Workspaces list.
    expect(
      resolveWorkspaceOwnerBot(
        { hostId: "host-a", id: "wks-main-bot", directory: mainBot.workspaceDir },
        index,
      ),
    ).toEqual({
      ownerBotKey: "host-a:primary",
      isContainerWorkspace: true,
      reason: "container",
    });

    // Remote host task spawned by a side topic of Alpha routes to Alpha (including grandchildren).
    expect(
      resolveWorkspaceOwnerBot(
        { hostId: "host-b", id: "wks-remote-spawned-by-alpha-topic", directory: "/tmp/misc" },
        index,
      ),
    ).toEqual({
      ownerBotKey: "host-a:alpha",
      isContainerWorkspace: false,
      reason: "parent-lineage",
    });
    expect(
      resolveWorkspaceOwnerBot(
        { hostId: "host-b", id: "wks-remote-grandchild", directory: "/tmp/other" },
        index,
      ),
    ).toEqual({
      ownerBotKey: "host-a:alpha",
      isContainerWorkspace: false,
      reason: "parent-lineage",
    });

    // Manually opened remote workspace matching projectRules routes to Alpha even on a 0-Bot host.
    expect(
      resolveWorkspaceOwnerBot(
        {
          hostId: "host-b",
          id: "wks-remote-manual-alpha",
          projectRootPath: "/work/alpha-app",
          projectDisplayName: "alpha-app",
        },
        index,
      ),
    ).toEqual({
      ownerBotKey: "host-a:alpha",
      isContainerWorkspace: false,
      reason: "project-rule",
    });

    // Unmatched workspace falls back to Primary Bot.
    expect(
      resolveWorkspaceOwnerBot(
        {
          hostId: "host-b",
          id: "wks-random-sandbox",
          projectRootPath: "/work/sandbox",
          projectDisplayName: "sandbox",
        },
        index,
      ),
    ).toEqual({
      ownerBotKey: "host-a:primary",
      isContainerWorkspace: false,
      reason: "primary-fallback",
    });

    // Agent owner resolution follows both direct Bot chat and workspace owner.
    expect(
      resolveAgentOwnerBotKey(
        { hostId: "host-a", id: "agent-alpha-topic-1", workspaceId: "wks-alpha-bot" },
        null,
        index,
      ),
    ).toBe("host-a:alpha");
  });

  test("the workspace an imported main session runs in is the Bot's own, not one of its tasks", () => {
    const bot = makeBotRecord({ id: "flow", name: "Flow", primary: true, workspaceId: "wks-topics", mainAgentId: "main" });
    const bots = buildCrossHostBotList([
      { serverId: "h", hostLabel: "h", online: true, canMutate: true, snapshot: makeSnapshot("h", [bot]) },
    ]);
    const index = buildWorkspaceOwnershipIndex({
      bots,
      agents: [{ hostId: "h", id: "main", workspaceId: "wks-imported" }],
    });
    const isContainer = (hostId: string, id: string) =>
      resolveWorkspaceOwnerBot({ hostId, id }, index).isContainerWorkspace;
    expect(isContainer("h", "wks-imported")).toBe(true);
    expect(isContainer("h", "wks-topics")).toBe(true);
    expect(isContainer("h", "wks-task")).toBe(false);
    expect(isContainer("other-host", "wks-imported")).toBe(false);
  });

  test("returns no-bots when zero Bots exist across connected hosts", () => {
    const index = buildWorkspaceOwnershipIndex({ bots: [], agents: [] });
    expect(
      resolveWorkspaceOwnerBot({ hostId: "host-a", id: "wks-1", directory: "/work/app" }, index),
    ).toEqual({
      ownerBotKey: null,
      isContainerWorkspace: false,
      reason: "no-bots",
    });
  });
});
