import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import {
  DAY_MS,
  IdleArchiveCoordinator,
  prepareWorktreeForArchive,
  rollbackWorktreeSnapshot,
  type IdleArchiveAgent,
  type IdleArchiveArchiveResult,
  type IdleArchiveHost,
  type IdleArchiveTerminal,
  type IdleArchiveWorkspace,
} from "./idle-archive";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test-author",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test-author",
    },
  }).trim();
}

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ask-inbox-idle-archive-"));
  tempDirs.push(dir);
  git(dir, "init", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\nbuild/\n.wrangler/\n.env\n*.db\n");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git(dir, "add", ".gitignore", "README.md");
  git(dir, "commit", "-m", "initial");
  return dir;
}

function makeSnapshot(overrides: Partial<HostInboxSnapshot> = {}): HostInboxSnapshot {
  return {
    serverId: "srv_test",
    hostLabel: "Test Host",
    generatedAtMs: Date.now(),
    revision: 1,
    items: [],
    primaryReturnTarget: null,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<AskInboxConfig> = {}): AskInboxConfig {
  return {
    ...DEFAULT_ASK_INBOX_CONFIG,
    idleArchiveEnabled: true,
    idleArchiveDays: 3,
    idleArchiveOptOutLabel: "keep",
    idleArchiveSnapshotDirtyWorktrees: true,
    ...overrides,
  };
}

const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
const OLD_ISO = new Date(NOW_MS - 4 * DAY_MS).toISOString();
const RECENT_ISO = new Date(NOW_MS - 1 * DAY_MS).toISOString();

function makeWorkspace(overrides: Partial<IdleArchiveWorkspace> = {}): IdleArchiveWorkspace {
  return {
    id: "wks_1",
    name: "Task 1",
    projectDisplayName: "demo",
    workspaceDirectory: "/tmp/demo",
    workspaceKind: "directory",
    status: "done",
    statusEnteredAt: OLD_ISO,
    createdAt: OLD_ISO,
    labels: [],
    ...overrides,
  };
}

function makeAgent(overrides: Partial<IdleArchiveAgent> = {}): IdleArchiveAgent {
  return {
    id: "agt_1",
    workspaceId: "wks_1",
    status: "idle",
    updatedAt: OLD_ISO,
    createdAt: OLD_ISO,
    labels: {},
    metadata: {},
    pendingPermissions: [],
    ...overrides,
  };
}

function createFakeHost(state: {
  workspaces: IdleArchiveWorkspace[];
  agents: IdleArchiveAgent[];
  terminals?: IdleArchiveTerminal[];
  terminalsReadable?: boolean;
  completeWorkspaces?: boolean;
  completeAgents?: boolean;
  pendingTimelineAgentIds?: Set<string>;
  archiveResult?: IdleArchiveArchiveResult;
  onArchive?: (workspaceId: string) => IdleArchiveArchiveResult | Promise<IdleArchiveArchiveResult>;
}): { host: IdleArchiveHost; archivedIds: string[]; metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> } {
  const archivedIds: string[] = [];
  const metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const host: IdleArchiveHost = {
    async listWorkspaces() {
      return { complete: state.completeWorkspaces ?? true, workspaces: state.workspaces };
    },
    async listAgents() {
      return { complete: state.completeAgents ?? true, agents: state.agents };
    },
    async listActiveTerminals() {
      return {
        readable: state.terminalsReadable ?? true,
        terminals: state.terminals ?? [],
      };
    },
    async hasUnansweredTimelineQuestion(agent) {
      return {
        readable: true,
        pending: state.pendingTimelineAgentIds?.has(agent.id) ?? false,
      };
    },
    async refreshWorkspace(id) {
      return state.workspaces.find((ws) => ws.id === id) ?? null;
    },
    async setMetadata(id, patch) {
      metadataWrites.push({ id, patch });
    },
    async archive(id) {
      archivedIds.push(id);
      if (state.onArchive) return state.onArchive(id);
      return state.archiveResult ?? { archivedAt: new Date(NOW_MS).toISOString() };
    },
  };
  return { host, archivedIds, metadataWrites };
}

describe("prepareWorktreeForArchive (real git safety invariants)", () => {
  test("clean unmerged worktree is allowed without remote push", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "explore/test-feature");
    writeFileSync(join(dir, "feature.ts"), "export const x = 1;\n");
    git(dir, "add", "feature.ts");
    git(dir, "commit", "-m", "local unpushed work");

    const outcome = await prepareWorktreeForArchive(dir, {
      allowSnapshot: false,
      reverifySafe: async () => true,
    });
    expect(outcome).toEqual({ action: "clean" });
  });

  test("rejects secrets including .aws/credentials, .envrc, service-account.json, and .p8", async () => {
    for (const [subpath, content] of [
      [".aws/credentials", "[default]\naws_secret_access_key=x\n"],
      [".envrc", "export SECRET=1\n"],
      ["config/service-account.json", "{\"private_key\":\"x\"}\n"],
      ["newdir/AuthKey.p8", "-----BEGIN PRIVATE KEY-----\n"],
    ] as const) {
      const dir = makeTempRepo();
      const target = join(dir, subpath);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content);

      const outcome = await prepareWorktreeForArchive(dir, {
        allowSnapshot: true,
        reverifySafe: async () => true,
      });
      expect(outcome).toEqual({ action: "skip", reason: "sensitive_file" });
    }
  });

  test("rejects hidden .env inside ignored build/ and rejects .wrangler/ while allowing node_modules and clean build/", async () => {
    const dir = makeTempRepo();
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "build", "app.js"), "console.log(1);\n");
    expect(
      await prepareWorktreeForArchive(dir, {
        allowSnapshot: false,
        reverifySafe: async () => true,
      }),
    ).toEqual({ action: "clean" });

    writeFileSync(join(dir, "build", ".env"), "SECRET=123\n");
    expect(
      await prepareWorktreeForArchive(dir, {
        allowSnapshot: true,
        reverifySafe: async () => true,
      }),
    ).toEqual({ action: "skip", reason: "ignored_files" });

    rmSync(join(dir, "build", ".env"));
    mkdirSync(join(dir, ".wrangler", "state"), { recursive: true });
    writeFileSync(join(dir, ".wrangler", "state", "d1.sqlite"), "data\n");
    expect(
      await prepareWorktreeForArchive(dir, {
        allowSnapshot: true,
        reverifySafe: async () => true,
      }),
    ).toEqual({ action: "skip", reason: "ignored_files" });
  });

  test("skips worktree with pre-existing staged index changes without clobbering staging", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "explore/staged");
    writeFileSync(join(dir, "staged.ts"), "export const a = 1;\n");
    git(dir, "add", "staged.ts");

    const outcome = await prepareWorktreeForArchive(dir, {
      allowSnapshot: true,
      reverifySafe: async () => true,
    });
    expect(outcome).toEqual({ action: "skip", reason: "staged_changes_present" });
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("staged.ts");
  });

  test("rejects detached HEAD with unreferenced commits", async () => {
    const dir = makeTempRepo();
    const baseSha = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "--detach", baseSha);
    writeFileSync(join(dir, "orphan.txt"), "unreferenced\n");
    git(dir, "add", "orphan.txt");
    git(dir, "commit", "-m", "detached commit");

    const outcome = await prepareWorktreeForArchive(dir, {
      allowSnapshot: true,
      reverifySafe: async () => true,
    });
    expect(outcome).toEqual({ action: "skip", reason: "detached_unreferenced" });
  });

  test("snapshots ordinary dirty changes via isolated index + CAS ref and rolls back safely", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "explore/dirty-branch");
    const beforeHead = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "README.md"), "updated content\n");
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "notes.txt"), "draft\n");

    const outcome = await prepareWorktreeForArchive(dir, {
      allowSnapshot: true,
      reverifySafe: async () => true,
    });
    expect(outcome.action).toBe("snapshotted");
    if (outcome.action !== "snapshotted") return;
    expect(outcome.receipt.prevHead).toBe(beforeHead);
    expect(git(dir, "log", "-1", "--format=%s")).toBe("wip: auto-snapshot before idle archive");
    expect(git(dir, "status", "--porcelain")).toBe("");

    await rollbackWorktreeSnapshot(outcome.receipt);
    expect(git(dir, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(git(dir, "status", "--porcelain")).toContain("README.md");
  });
});

describe("IdleArchiveCoordinator protection boundaries", () => {
  const fakePaseo = {} as Parameters<IdleArchiveCoordinator["sweep"]>[0];

  test("protects pending cards, 8+ day timeline questions, open tabs, workspace/agent heartbeats, running lifecycle scripts, non-done statuses, terminals, schedules, bots, pins, and keep labels", async () => {
    const workspaces: IdleArchiveWorkspace[] = [
      makeWorkspace({ id: "wks_done_card", name: "Has pending card despite done status" }),
      makeWorkspace({ id: "wks_old_q", name: "8-day-old unanswered text question" }),
      makeWorkspace({ id: "wks_open_tab", name: "Has open agent tab" }),
      makeWorkspace({ id: "wks_ws_hb", name: "Has workspace heartbeatCount", heartbeatCount: 2 }),
      makeWorkspace({ id: "wks_script", name: "Running lifecycle script", scripts: [{ lifecycle: "running" }] }),
      makeWorkspace({ id: "wks_attention", name: "Attention status", status: "attention" }),
      makeWorkspace({ id: "wks_failed", name: "Failed status", status: "failed" }),
      makeWorkspace({ id: "wks_terminal", name: "Has live terminal" }),
      makeWorkspace({ id: "wks_schedule", name: "Targeted by schedule" }),
      makeWorkspace({ id: "wks_bot", name: "Resident Bot" }),
      makeWorkspace({ id: "wks_pinned", name: "Pinned", pinnedAt: OLD_ISO }),
      makeWorkspace({ id: "wks_keep", name: "Opt-out", labels: ["keep"] }),
      makeWorkspace({ id: "wks_recent", name: "Recent", statusEnteredAt: RECENT_ISO, createdAt: RECENT_ISO }),
      makeWorkspace({ id: "wks_eligible", name: "Eligible idle workspace" }),
    ];
    const agents: IdleArchiveAgent[] = [
      makeAgent({ id: "agt_card", workspaceId: "wks_done_card" }),
      makeAgent({ id: "agt_old_q", workspaceId: "wks_old_q" }),
      makeAgent({
        id: "agt_tab",
        workspaceId: "wks_open_tab",
        labels: { "paseo.open-agent-tab.desktop": "true" },
      }),
      makeAgent({ id: "agt_term", workspaceId: "wks_terminal" }),
      makeAgent({ id: "agt_sched", workspaceId: "wks_schedule" }),
      makeAgent({
        id: "agt_bot",
        workspaceId: "wks_bot",
        metadata: { "personal-assistants.bot-id": "primary" },
      }),
      makeAgent({ id: "agt_eligible", workspaceId: "wks_eligible" }),
    ];
    const { host, archivedIds } = createFakeHost({
      workspaces,
      agents,
      terminals: [{ id: "term_1", workspaceId: "wks_terminal", status: "running" }],
      pendingTimelineAgentIds: new Set(["agt_old_q"]),
    });

    const coordinator = new IdleArchiveCoordinator({
      getConfig: () => makeConfig(),
      getInboxSnapshot: async () => ({
        snapshot: makeSnapshot({
          items: [
            {
              kind: "structured-question",
              fingerprint: "fp_1",
              serverId: "srv_test",
              hostLabel: "Test",
              agentId: "agt_card",
              workspaceId: "wks_done_card",
              agentTitle: "Card Agent",
              workspaceTitle: "Card WS",
              provider: "antigravity",
              projectKey: "demo",
              projectLabel: "Demo",
              projectOrder: 10,
              isBot: false,
              scheduleId: null,
              askedAt: NOW_MS - 4 * DAY_MS,
              questions: [],
              precedingContext: "",
              replyPromptSummary: "",
              cardId: "card_1",
              createdAtIso: OLD_ISO,
              cardData: { cardId: "card_1", createdAt: OLD_ISO, questions: [], status: "pending" },
            },
          ],
        }),
        incomplete: false,
        failedAgentIds: new Set(),
      }),
      getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
      listScheduleTargets: async () => ({
        readable: true,
        agentIds: new Set(["agt_sched"]),
        workspaceIds: new Set(),
        cwds: new Set(),
      }),
      createHost: () => host,
      now: () => NOW_MS,
      log: () => {},
      warn: () => {},
    });

    const result = await coordinator.sweep(fakePaseo);
    expect(result.archived).toEqual(["wks_eligible"]);
    expect(archivedIds).toEqual(["wks_eligible"]);
    const skipById = new Map(result.skipped.map((s) => [s.workspaceId, s.reason]));
    expect(skipById.get("wks_done_card")).toBe("inbox_structured-question");
    expect(skipById.get("wks_old_q")).toBe("unanswered_timeline_question");
    expect(skipById.get("wks_open_tab")).toBe("open_tab");
    expect(skipById.get("wks_ws_hb")).toBe("active_heartbeat");
    expect(skipById.get("wks_script")).toBe("script_running");
    expect(skipById.get("wks_attention")).toBe("status_attention");
    expect(skipById.get("wks_failed")).toBe("status_failed");
    expect(skipById.get("wks_terminal")).toBe("live_terminal");
    expect(skipById.get("wks_schedule")).toBe("schedule_target");
    expect(skipById.get("wks_bot")).toBe("resident_bot");
    expect(skipById.get("wks_pinned")).toBe("pinned");
    expect(skipById.get("wks_keep")).toBe("opt_out_label");
  });

  test("aborts fail-closed when pagination is incomplete or terminals are unreadable", async () => {
    const { host, archivedIds } = createFakeHost({
      workspaces: [makeWorkspace({ id: "wks_eligible" })],
      agents: [makeAgent({ id: "agt_1", workspaceId: "wks_eligible" })],
      completeAgents: false,
    });
    const coordinator = new IdleArchiveCoordinator({
      getConfig: () => makeConfig(),
      getInboxSnapshot: async () => ({
        snapshot: makeSnapshot(),
        incomplete: false,
        failedAgentIds: new Set(),
      }),
      getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
      listScheduleTargets: async () => ({
        readable: true,
        agentIds: new Set(),
        workspaceIds: new Set(),
        cwds: new Set(),
      }),
      createHost: () => host,
      now: () => NOW_MS,
      log: () => {},
      warn: () => {},
    });

    const result = await coordinator.sweep(fakePaseo);
    expect(result.abortedReason).toBe("incomplete_enumeration");
    expect(archivedIds).toEqual([]);
  });

  test("rolls back WIP snapshot if daemon returns archive warnings", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "explore/rollback-test");
    const beforeHead = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "README.md"), "unsaved\n");

    const { host } = createFakeHost({
      workspaces: [
        makeWorkspace({
          id: "wks_wt",
          workspaceKind: "worktree",
          worktreeSlug: "rollback-test",
          workspaceDirectory: dir,
        }),
      ],
      agents: [makeAgent({ id: "agt_1", workspaceId: "wks_wt" })],
      archiveResult: { warnings: ["unmerged changes warning"] },
    });

    const coordinator = new IdleArchiveCoordinator({
      getConfig: () => makeConfig(),
      getInboxSnapshot: async () => ({
        snapshot: makeSnapshot(),
        incomplete: false,
        failedAgentIds: new Set(),
      }),
      getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
      listScheduleTargets: async () => ({
        readable: true,
        agentIds: new Set(),
        workspaceIds: new Set(),
        cwds: new Set(),
      }),
      createHost: () => host,
      now: () => NOW_MS,
      log: () => {},
      warn: () => {},
    });

    const result = await coordinator.sweep(fakePaseo);
    expect(result.archived).toEqual([]);
    expect(result.failed).toEqual([{ workspaceId: "wks_wt", error: "archive_warnings" }]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(git(dir, "status", "--porcelain")).toContain("README.md");
  });
});
