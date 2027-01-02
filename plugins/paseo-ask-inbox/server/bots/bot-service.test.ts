import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY,
  ASK_INBOX_BOT_DRAFT_META_KEY,
  ASK_INBOX_BOT_ID_META_KEY,
  ASK_INBOX_BOT_RULE_INJECT_META_KEY,
  ASK_INBOX_BOT_THREAD_META_KEY,
} from "../../shared/bots";
import { anchorRank, NO_REPLY_ANCHOR_CONTENT_HASH } from "../../shared/ask-card";
import { DEFAULT_ASK_INBOX_CONFIG } from "../../shared/settings";
import { ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY, BotService } from "./bot-service";
import {
  BOT_ROLE_PRECEDENCE_MARKER,
  BOT_RULE_FILES_MARKER,
  MAX_INJECTED_RULE_FILE_BYTES,
} from "./rule-file-injector";

type Paseo = PluginHandlerContext["paseo"];

interface FakeAgent {
  id: string;
  workspaceId: string;
  cwd: string;
  title: string;
  status: string;
  archivedAt: string | null;
  background?: boolean;
  parentAgentId?: string | null;
  labels?: Record<string, string>;
  metadata: Record<string, unknown>;
  persistence?: { sessionId?: string };
  timelineEntries: Array<{ turnId?: string; timestamp: string; item: Record<string, unknown> }>;
}

interface FakeWorkspace {
  id: string;
  title: string;
  workspaceDirectory: string;
  background: boolean;
  archivedAt: string | null;
  archivingAt: string | null;
}

function createFakePaseo(options?: {
  failNextAgentCreate?: boolean;
  projects?: Array<{ projectRootPath: string; projectDisplayName: string }>;
  agentProfiles?: Array<{
    id: string;
    provider: string;
    model?: string;
    modeId?: string;
    thinkingOptionId?: string;
  }>;
}) {
  const agents = new Map<string, FakeAgent>();
  const workspaces = new Map<string, FakeWorkspace>();
  const createdAgentCalls: Array<Record<string, unknown>> = [];
  let wsSeq = 1;
  let failNextCreate = options?.failNextAgentCreate ?? false;
  let failRefreshAgentId: string | null = null;
  let failArchiveAgentId: string | null = null;
  let failSetMetadataAgentId: string | null = null;

  const paseo = {
    config: {
      get: async () => ({ config: { agentProfiles: options?.agentProfiles ?? [] } }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          {
            provider: "demo-provider",
            enabled: true,
            status: "ready",
            models: [{ id: "demo-model", label: "Demo", isDefault: true, isSelectable: true }],
          },
        ],
      }),
    },
    projects: {
      list: async () => ({ projects: options?.projects ?? [] }),
    },
    workspaces: {
      create: async (req: { source: { kind: string; path: string }; title?: string; background?: boolean }) => {
        const id = `wks-${wsSeq++}`;
        const ws: FakeWorkspace = {
          id,
          title: req.title ?? "Bot",
          workspaceDirectory: req.source.path,
          background: Boolean(req.background),
          archivedAt: null,
          archivingAt: null,
        };
        workspaces.set(id, ws);
        return { id };
      },
      ref: (workspaceId: string) => ({
        id: workspaceId,
        refresh: async () => workspaces.get(workspaceId) ?? null,
        agents: {
          create: async (opts: {
            agentId?: string;
            idempotencyKey?: string;
            config: { provider: string; modeId?: string; thinkingOptionId?: string };
            title?: string;
            background?: boolean;
            metadata?: Record<string, unknown>;
          }) => {
            if (failNextCreate) {
              failNextCreate = false;
              throw new Error("Simulated create failure");
            }
            if (!opts.config.provider.includes("/")) {
              throw new Error('Expected config.provider in "provider/model" format');
            }
            const ws = workspaces.get(workspaceId);
            if (!ws) throw new Error(`Missing workspace ${workspaceId}`);
            const id = opts.agentId ?? `agent-${createdAgentCalls.length + 1}`;
            createdAgentCalls.push({ workspaceId, ...opts });
            agents.set(id, {
              id,
              workspaceId,
              cwd: ws.workspaceDirectory,
              title: opts.title ?? "",
              status: "idle",
              archivedAt: null,
              background: opts.background ?? false,
              metadata: { ...(opts.metadata ?? {}) },
              persistence: { sessionId: `sess-${id}` },
              timelineEntries: [],
            });
            return { id };
          },
        },
      }),
    },
    agents: {
      ref: (agentId: string) => ({
        id: agentId,
        refresh: async () => {
          if (failRefreshAgentId === agentId) {
            throw new Error("Simulated transient refresh failure");
          }
          const agent = agents.get(agentId);
          return agent ? { agent, project: null } : null;
        },
        update: async (patch: { title?: string }) => {
          const agent = agents.get(agentId);
          if (agent && patch.title) agent.title = patch.title;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          if (failSetMetadataAgentId === agentId) {
            throw new Error("Simulated metadata write rejection");
          }
          const agent = agents.get(agentId);
          if (!agent) return;
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete agent.metadata[key];
            else agent.metadata[key] = value;
          }
        },
        archive: async () => {
          if (failArchiveAgentId === agentId) {
            throw new Error("Simulated archive failure");
          }
          const agent = agents.get(agentId);
          if (agent) agent.archivedAt = new Date().toISOString();
        },
        timeline: {
          refetch: async () => ({
            entries: agents.get(agentId)?.timelineEntries ?? [],
            error: null,
          }),
        },
      }),
    },
  } as unknown as Paseo;

  return {
    paseo,
    agents,
    workspaces,
    createdAgentCalls,
    setFailNextCreate(v: boolean) {
      failNextCreate = v;
    },
    setFailRefresh(agentId: string | null) {
      failRefreshAgentId = agentId;
    },
    setFailArchive(agentId: string | null) {
      failArchiveAgentId = agentId;
    },
    setFailSetMetadata(agentId: string | null) {
      failSetMetadataAgentId = agentId;
    },
  };
}

describe("BotService stateful lifecycle, security, and migration", () => {
  let rootDir = "";
  let dataDir = "";
  let paseoHome = "";
  let clockMs = 1_700_000_000_000;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "ask-inbox-bots-"));
    paseoHome = join(rootDir, ".paseo");
    dataDir = join(paseoHome, "plugin-data", "paseo-ask-inbox");
    await mkdir(dataDir, { recursive: true });
    clockMs = 1_700_000_000_000;
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  function makeService() {
    return new BotService({
      dataDir,
      paseoHome,
      homeDir: rootDir,
      getHostIdentity: () => ({ serverId: "srv-test", hostLabel: "Test Host" }),
      getConfig: () => DEFAULT_ASK_INBOX_CONFIG,
      now: () => clockMs,
    });
  }

  test("creates Bot with provider/model normalization, rebinds workspace on directory change, and dedups open instructions", async () => {
    const fake = createFakePaseo();
    const service = makeService();
    try {
      const created = await service.createBot(
        {
          name: "MainBot",
          portrait: "diamond",
          color: "#EC9BAD",
          instructions: "Follow workspace charter.",
          agentConfig: { provider: "demo-provider" },
        },
        fake.paseo,
      );
      expect(created.ok).toBe(true);
      expect(created.bot?.primary).toBe(true);
      const botId = created.bot!.id;

      const ensured = await service.ensureMainSession(botId, fake.paseo);
      expect(ensured.ok).toBe(true);
      expect(ensured.created).toBe(true);
      expect(fake.createdAgentCalls[0]?.config).toMatchObject({
        provider: "demo-provider/demo-model",
      });
      expect(fake.createdAgentCalls[0]?.background).toBe(false);
      expect(fake.workspaces.get(ensured.workspaceId!)?.background).toBe(true);
      expect(service.getProtectedWorkspaceIds().has(ensured.workspaceId!)).toBe(true);

      // attachToAgentOpen injects instructions once and never duplicates during coexistence.
      const baseOpenReq = {
        agentId: ensured.agentId!,
        workspaceId: ensured.workspaceId!,
        provider: "demo-provider",
        cwd: "/tmp",
        reason: "create",
        purpose: "interactive",
        background: false,
        title: "MainBot",
        labels: {},
        metadata: { [ASK_INBOX_BOT_ID_META_KEY]: botId },
        env: {},
        tools: [],
        mcpServers: {},
        appendSystemPrompt: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [], mcpServers: true },
      } as unknown as PluginSessionOpenRequest;

      const firstOpen = await service.attachToAgentOpen(baseOpenReq);
      expect(firstOpen.appendSystemPrompt).toEqual(["Follow workspace charter."]);
      const secondOpen = await service.attachToAgentOpen(firstOpen);
      expect(secondOpen.appendSystemPrompt).toEqual(["Follow workspace charter."]);

      // Changing workspaceDir clears cached workspaceId; ensureMainSession does not overwrite it
      // with the old live session's mismatched workspace, and subsequent topics bind to newDir.
      const newDir = join(rootDir, "custom-project");
      await mkdir(newDir, { recursive: true });
      const updated = await service.updateBot({ botId, workspaceDir: newDir }, fake.paseo);
      expect(updated.ok).toBe(true);
      expect(updated.workspaceRebound).toBe(true);

      const rechecked = await service.ensureMainSession(botId, fake.paseo);
      expect(rechecked.ok).toBe(true);
      expect(rechecked.created).toBe(false);
      expect((await service.getSnapshot()).bots[0]?.workspaceId).toBeNull();

      const topic = await service.createSideTopic(botId, "Side topic", fake.paseo);
      expect(topic.ok).toBe(true);
      expect(topic.workspaceId).not.toBe(ensured.workspaceId);
      expect(fake.workspaces.get(topic.workspaceId!)?.workspaceDirectory).toBe(newDir);
    } finally {
      await service.dispose();
    }
  });

  test("rotateMain keeps old session intact on create failure, transfers primary cleanly, and resists late archive events", async () => {
    const fake = createFakePaseo();
    const service = makeService();
    try {
      const { bot } = await service.createBot({ name: "MainBot" }, fake.paseo);
      const ensured = await service.ensureMainSession(bot!.id, fake.paseo);
      const oldMainId = ensured.agentId!;

      // Transient refresh error during normal open must preserve mainAgentId instead of spawning a second primary.
      fake.setFailRefresh(oldMainId);
      const failedOpen = await service.ensureMainSession(bot!.id, fake.paseo);
      expect(failedOpen.ok).toBe(false);
      expect((await service.getSnapshot()).bots[0]?.mainAgentId).toBe(oldMainId);
      fake.setFailRefresh(null);

      // Failure during new-session creation must keep oldMainId live and unarchived.
      fake.setFailNextCreate(true);
      const failedRotate = await service.rotateMainSession(bot!.id, fake.paseo);
      expect(failedRotate.ok).toBe(false);
      expect(fake.agents.get(oldMainId)?.archivedAt).toBeNull();
      expect((await service.getSnapshot()).bots[0]?.mainAgentId).toBe(oldMainId);

      // Archive failure during rotation retains pendingRotation until startup recovery completes archiving.
      fake.setFailArchive(oldMainId);
      const partialRotate = await service.rotateMainSession(bot!.id, fake.paseo);
      expect(partialRotate.ok).toBe(true);
      expect(partialRotate.error).toBeDefined();
      const newMainId = partialRotate.agentId!;
      expect(newMainId).not.toBe(oldMainId);
      expect(fake.agents.get(oldMainId)?.archivedAt).toBeNull();
      fake.setFailArchive(null);

      const restarted = makeService();
      try {
        await restarted.recoverPendingRotations(fake.paseo);
        expect(fake.agents.get(oldMainId)?.archivedAt).not.toBeNull();
        expect(fake.agents.get(oldMainId)?.metadata["bot-identity.primary"]).toBeUndefined();
        expect(fake.agents.get(newMainId)?.metadata["bot-identity.primary"]).toBe(true);

        // Late archive callback for oldMainId must NEVER clobber newMainId.
        await restarted.onAgentArchived(oldMainId);
        const snap = await restarted.getSnapshot();
        expect(snap.bots[0]?.mainAgentId).toBe(newMainId);
        expect(snap.bots[0]?.historyAgentIds).toContain(oldMainId);
      } finally {
        await restarted.dispose();
      }
    } finally {
      await service.dispose();
    }
  });

  test("tracks per-agent unread independently, suppresses NO_REPLY, and auto-adopts native tabs in Bot workspace", async () => {
    const fake = createFakePaseo();
    const service = makeService();
    try {
      const { bot } = await service.createBot({ name: "MainBot" }, fake.paseo);
      const main = await service.ensureMainSession(bot!.id, fake.paseo);
      const topic = await service.createSideTopic(bot!.id, "Audit", fake.paseo);

      // Explicit working identity (routine) inside the Bot workspace must NEVER be overwritten as a resident Bot.
      const routineId = "routine-worker-1";
      fake.agents.set(routineId, {
        id: routineId,
        workspaceId: main.workspaceId!,
        cwd: fake.workspaces.get(main.workspaceId!)!.workspaceDirectory,
        title: "Daily Routine",
        status: "idle",
        archivedAt: null,
        background: false,
        labels: { "bot-identity.role": "routine", "bot-identity.id": "reports" },
        metadata: { "bot-identity.role": "routine", "bot-identity.id": "reports" },
        timelineEntries: [],
      });
      await service.onAgentCreated(
        { id: routineId, workspaceId: main.workspaceId!, background: false, parentAgentId: null, metadata: {} },
        fake.paseo,
      );
      expect((await service.getSnapshot()).bots[0]?.sideTopicAgentIds).not.toContain(routineId);
      expect(fake.agents.get(routineId)?.metadata["bot-identity.role"]).toBe("routine");

      // Native '+' tab opened inside the Bot's container workspace is auto-adopted as a side topic.
      const nativeTabId = "native-tab-agent";
      fake.agents.set(nativeTabId, {
        id: nativeTabId,
        workspaceId: main.workspaceId!,
        cwd: fake.workspaces.get(main.workspaceId!)!.workspaceDirectory,
        title: "New chat",
        status: "idle",
        archivedAt: null,
        background: false,
        metadata: {},
        timelineEntries: [],
      });
      await service.onAgentCreated(fake.agents.get(nativeTabId)!, fake.paseo);
      expect((await service.getSnapshot()).bots[0]?.sideTopicAgentIds).toContain(nativeTabId);
      expect(fake.agents.get(nativeTabId)?.metadata[ASK_INBOX_BOT_THREAD_META_KEY]).toBe("topic");

      // NO_REPLY turn on main never marks unread.
      fake.agents.get(main.agentId!)!.timelineEntries = [
        { turnId: "t1", timestamp: new Date(clockMs).toISOString(), item: { type: "assistant_message", text: "NO_REPLY" } },
      ];
      await service.onTurnAfter({
        agentId: main.agentId!,
        turnId: "t1",
        outcomeKind: "completed",
        paseo: fake.paseo,
      });
      expect((await service.getSnapshot()).bots[0]?.unreadCount).toBe(0);

      // Substantive turn on topic marks topic unread; starting a turn on main must NOT clear topic unread.
      clockMs += 1_000;
      fake.agents.get(topic.agentId!)!.timelineEntries = [
        { turnId: "t2", timestamp: new Date(clockMs).toISOString(), item: { type: "assistant_message", text: "Audit ready." } },
      ];
      await service.onTurnAfter({
        agentId: topic.agentId!,
        turnId: "t2",
        outcomeKind: "completed",
        paseo: fake.paseo,
      });
      clockMs += 500;
      service.onTurnBefore(main.agentId!);
      const afterMainStart = (await service.getSnapshot()).bots[0]!;
      expect(afterMainStart.unreadCount).toBe(1);
      expect(afterMainStart.unreadByAgent[topic.agentId!]).toBeDefined();

      // Marking topic viewed clears only its unread.
      clockMs += 500;
      await service.markViewed(bot!.id, topic.agentId!);
      expect((await service.getSnapshot()).bots[0]?.unreadCount).toBe(0);
    } finally {
      await service.dispose();
    }
  });

  test("a new tab in a Bot workspace carries the Bot's instructions from its first launch, and other sessions there do not", async () => {
    const fake = createFakePaseo();
    const service = makeService();
    try {
      const { bot } = await service.createBot(
        { name: "Flow", instructions: "Standing note.", injectRuleFiles: true, claudeAgent: "manager" },
        fake.paseo,
      );
      const { workspaceId } = await service.ensureMainSession(bot!.id, fake.paseo);
      const instructionsFor = async (overrides: Record<string, unknown> = {}) => {
        const opened = await service.attachToAgentOpen({
          agentId: "native-tab", workspaceId, provider: "demo-provider", cwd: rootDir,
          reason: "create", purpose: "interactive", background: false,
          labels: {}, metadata: {}, appendSystemPrompt: [],
          ...overrides,
        } as unknown as PluginSessionOpenRequest);
        return opened.appendSystemPrompt;
      };
      expect(await instructionsFor()).toEqual(["Standing note."]);
      for (const other of [
        { workspaceId: "wks-elsewhere" },
        { background: true },
        { reason: "resume" },
        { labels: { "paseo.parent-agent-id": "lead" } },
        { labels: { "paseo.schedule-run": "run-1" } },
        { metadata: { "bot-identity.id": "reports", "bot-identity.role": "routine" } },
        { metadata: { [ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY]: true } },
      ]) {
        expect(await instructionsFor(other)).toEqual([]);
      }

      const create = (metadata: Record<string, unknown>, target: string | null = workspaceId!) =>
        service.attachToAgentCreate({
          config: { provider: "claude", cwd: rootDir },
          metadata: metadata as never,
          workspaceId: target,
        });
      const marker = { [ASK_INBOX_BOT_DRAFT_META_KEY]: { botId: bot!.id }, kept: 1 };
      const claimed = await create(marker);
      expect(claimed.metadata).toMatchObject({
        kept: 1,
        "bot-identity.role": "resident",
        [ASK_INBOX_BOT_ID_META_KEY]: bot!.id,
        [ASK_INBOX_BOT_RULE_INJECT_META_KEY]: true,
      });
      expect(claimed.metadata).not.toHaveProperty([ASK_INBOX_BOT_DRAFT_META_KEY]);
      expect(claimed.config.providerOptions?.extraArgs).toEqual({ agent: "manager" });
      expect((await create(marker, "wks-elsewhere")).metadata).toEqual({ kept: 1 });
      expect((await create({})).config.providerOptions).toBeUndefined();

      const topic = {
        id: "claimed-topic", workspaceId: workspaceId!, cwd: rootDir, title: "", status: "idle",
        archivedAt: null, background: false, labels: {}, metadata: claimed.metadata!, timelineEntries: [],
      };
      const child = { ...topic, id: "child", labels: { "paseo.parent-agent-id": "claimed-topic" } };
      for (const agent of [topic, child]) {
        fake.agents.set(agent.id, agent);
        await service.onAgentCreated(agent, fake.paseo);
      }
      expect((await service.getSnapshot()).bots[0]?.sideTopicAgentIds).toEqual(["claimed-topic"]);
    } finally {
      await service.dispose();
    }
  });

  test("the workspace an imported main session still runs in counts as the Bot's own until that session is replaced", async () => {
    const fake = createFakePaseo();
    const service = makeService();
    try {
      const { bot } = await service.createBot({ name: "Flow", instructions: "Standing note." }, fake.paseo);
      const { agentId } = await service.ensureMainSession(bot!.id, fake.paseo);
      fake.agents.get(agentId!)!.workspaceId = "wks-imported";
      const tab = (id: string) => ({
        id, workspaceId: "wks-imported", cwd: rootDir, title: "", status: "idle",
        archivedAt: null, background: false, labels: {}, metadata: {}, timelineEntries: [],
      });
      const adopt = async (id: string) => {
        fake.agents.set(id, tab(id));
        await service.onAgentCreated(tab(id), fake.paseo);
        return (await service.getSnapshot()).bots[0]!.sideTopicAgentIds.includes(id);
      };
      expect(await adopt("before-binding")).toBe(false);
      await service.bindWorkspaces(fake.paseo);
      expect(await adopt("after-binding")).toBe(true);
      const rotated = await service.rotateMainSession(bot!.id, fake.paseo);
      expect((await service.getSnapshot()).bots[0]).toMatchObject({
        mainAgentId: rotated.agentId,
        historyAgentIds: [agentId],
      });
      expect(await adopt("after-rotation")).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  test("rule-file reader allows Bot workspaceDir AGENTS.md and registered project docs while blocking secrets and symlink escapes", async () => {
    const projectDir = join(rootDir, "project-a");
    const secretDir = join(rootDir, "outside");
    await mkdir(projectDir, { recursive: true });
    await mkdir(secretDir, { recursive: true });

    const projectDoc = join(projectDir, "CHARTER.md");
    const envFile = join(projectDir, ".env");
    const outsideSecret = join(secretDir, "private.txt");
    await writeFile(projectDoc, "# Project Charter\nRule 1");
    await writeFile(envFile, "API_KEY=secret");
    await writeFile(outsideSecret, "TOP SECRET");

    const fake = createFakePaseo({
      projects: [{ projectRootPath: projectDir, projectDisplayName: "project-a" }],
    });
    const service = makeService();
    try {
      const { bot } = await service.createBot(
        { name: "MainBot", ruleFiles: [projectDoc, envFile] },
        fake.paseo,
      );
      const wsDir = join(dataDir, "bots", bot!.id, "workspace");
      await mkdir(wsDir, { recursive: true });
      const localAgentsMd = join(wsDir, "AGENTS.md");
      const escapeLink = join(wsDir, "escape.md");
      await writeFile(localAgentsMd, "# Bot Rules\nBe concise.");
      await symlink(outsideSecret, escapeLink);

      // Allowed: direct AGENTS.md inside Bot's own plugin-data workspaceDir.
      const ownRead = await service.readRuleFile(bot!.id, localAgentsMd, fake.paseo);
      expect(ownRead.ok).toBe(true);
      expect(ownRead.content).toContain("Be concise.");

      // Allowed: registered project rule doc.
      const docRead = await service.readRuleFile(bot!.id, projectDoc, fake.paseo);
      expect(docRead.ok).toBe(true);
      expect(docRead.content).toContain("Project Charter");

      // Denied: sensitive .env file even if added to ruleFiles.
      const envRead = await service.readRuleFile(bot!.id, envFile, fake.paseo);
      expect(envRead.ok).toBe(false);

      // Denied: symlink escape outside allowed roots.
      const escapeRead = await service.readRuleFile(bot!.id, escapeLink, fake.paseo);
      expect(escapeRead.ok).toBe(false);

      // Denied: unregistered arbitrary file in projectDir.
      const otherDoc = join(projectDir, "OTHER.md");
      await writeFile(otherDoc, "other");
      const unregistered = await service.readRuleFile(bot!.id, otherDoc, fake.paseo);
      expect(unregistered.ok).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  test("lossless legacy import preserves >64 topics, agentId:null, archived bots, profileId, and unread; failed undo keeps retry record and corrupt store fails closed", async () => {
    const legacyDir = join(paseoHome, "plugin-data", "personal-assistants");
    const legacyBotWs = join(legacyDir, "bots", "primary", "workspace");
    await mkdir(legacyBotWs, { recursive: true });
    await writeFile(join(legacyBotWs, "AGENTS.md"), "# Imported Rules");
    const extraSideTopics = Array.from({ length: 65 }, (_, i) => `pa-sec-${i}`);
    await writeFile(
      join(legacyDir, "assistants.json"),
      JSON.stringify([
        {
          id: "primary",
          primary: true,
          name: "MainBot",
          role: "Personal Manager",
          portrait: "diamond",
          color: "#EC9BAD",
          agentConfig: { profileId: "prof-main" },
          agentId: "pa-main-1",
          history: ["pa-hist-1"],
          mcpChatWorkspaceId: "wks-pa-1",
          mcpSecondaryChats: [...extraSideTopics, "pa-sec-archived"],
          unread: { completedAt: "2026-01-02T00:00:00Z", failed: false },
        },
        {
          id: "unstarted",
          primary: false,
          name: "FreshBot",
          agentId: null,
        },
        {
          id: "retired",
          primary: false,
          name: "OldBot",
          agentId: "pa-old-1",
          archivedAt: "2026-01-01T00:00:00Z",
        },
      ]),
    );

    const fake = createFakePaseo({
      agentProfiles: [{ id: "prof-main", provider: "demo-provider", model: "demo-model" }],
    });
    fake.agents.set("pa-main-1", {
      id: "pa-main-1",
      workspaceId: "wks-pa-1",
      cwd: legacyBotWs,
      title: "MainBot",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "primary" },
      timelineEntries: [],
    });
    for (const secId of extraSideTopics) {
      fake.agents.set(secId, {
        id: secId,
        workspaceId: "wks-pa-1",
        cwd: legacyBotWs,
        title: `Topic ${secId}`,
        status: "idle",
        archivedAt: null,
        metadata: { "personal-assistants.bot-id": "primary" },
        timelineEntries: [],
      });
    }
    fake.agents.set("pa-sec-archived", {
      id: "pa-sec-archived",
      workspaceId: "wks-pa-1",
      cwd: legacyBotWs,
      title: "Topic Archived",
      status: "closed",
      archivedAt: "2026-01-01T00:00:00Z",
      metadata: {},
      timelineEntries: [],
    });

    const service = makeService();
    try {
      const detected = await service.detectLegacy();
      expect(detected.available).toBe(true);
      expect(detected.items).toHaveLength(3);

      const imported1 = await service.importLegacy(fake.paseo);
      expect(imported1.ok).toBe(true);
      expect(imported1.importedCount).toBe(3);

      // Restarting a fresh BotService preserves all 65 side topics, agentId:null, archived bot, profileId, and unread.
      const reloaded = makeService();
      try {
        const snap = await reloaded.getSnapshot();
        expect(snap.bots.map((b) => b.name)).toEqual(["MainBot", "FreshBot"]);
        expect(snap.archivedBots.map((b) => b.name)).toEqual(["OldBot"]);
        const mainBot = snap.bots.find((b) => b.name === "MainBot")!;
        expect(mainBot.sideTopicAgentIds).toHaveLength(65);
        expect(mainBot.historyAgentIds).toContain("pa-sec-archived");
        expect(mainBot.historyAgentIds).toContain("pa-hist-1");
        expect(mainBot.ruleFiles).toContain(join(legacyBotWs, "AGENTS.md"));
        expect(mainBot.agentConfig).toEqual({ profileId: "prof-main" });
        expect(mainBot.unreadCount).toBe(1);

        // Creating a topic on the profileId-configured Bot resolves via host profile config.
        const profileTopic = await reloaded.createSideTopic(mainBot.id, "Profile Topic", fake.paseo);
        expect(profileTopic.ok).toBe(true);
        expect(fake.createdAgentCalls.at(-1)?.config).toMatchObject({
          provider: "demo-provider/demo-model",
        });

        // Re-running import is strictly idempotent.
        const imported2 = await reloaded.importLegacy(fake.paseo);
        expect(imported2.importedCount).toBe(0);
        expect(imported2.skippedCount).toBe(3);

        // Undo failure on one agent reports ok:false and retains recovery metadata so retry succeeds.
        fake.setFailSetMetadata("pa-sec-0");
        const failedUndo = await reloaded.undoLegacyImport(fake.paseo);
        expect(failedUndo.ok).toBe(false);
        expect(failedUndo.removedCount).toBe(2);
        expect((await reloaded.getSnapshot()).bots.some((b) => b.name === "MainBot")).toBe(true);

        fake.setFailSetMetadata(null);
        const retryUndo = await reloaded.undoLegacyImport(fake.paseo);
        expect(retryUndo.ok).toBe(true);
        expect(retryUndo.removedCount).toBe(1);
        expect((await reloaded.getSnapshot()).bots).toHaveLength(0);
        expect(fake.agents.get("pa-main-1")?.metadata["personal-assistants.bot-id"]).toBe("primary");
        expect(fake.agents.get("pa-main-1")?.metadata["bot-identity.id"]).toBeUndefined();
      } finally {
        await reloaded.dispose();
      }

      // Corrupt store file fails closed on write without ever overwriting the original file on disk.
      await writeFile(join(dataDir, "bots.json"), "{ invalid json");
      const broken = makeService();
      try {
        await expect(broken.createBot({ name: "OverwriteAttempt" }, fake.paseo)).rejects.toThrow();
        expect(await readFile(join(dataDir, "bots.json"), "utf8")).toBe("{ invalid json");
        const health = async () => JSON.parse(await readFile(join(dataDir, "bot-bootstrap-health.json"), "utf8"));
        expect((await health()).issues).toContain("corrupt_bots");
        await writeFile(join(dataDir, "bots.json"), JSON.stringify({ bots: [] }));
        const repaired = makeService();
        await repaired.whenReady();
        expect((await health()).issues).toEqual([]);
        await repaired.dispose();
      } finally {
        await broken.dispose();
      }
    } finally {
      await service.dispose();
    }
  });

  test("dynamic rule injection relocates links, deduplicates per engine, guards secrets/pre-migration sessions, and stamps Claude --agent", async () => {
    const projectDir = join(rootDir, "project-root");
    const skillsDir = join(rootDir, "skills", "manager");
    const refsDir = join(skillsDir, "references");
    const claudeAgentsDir = join(rootDir, ".claude", "agents");
    const outsideDir = await mkdtemp(join(tmpdir(), "ask-inbox-outside-"));
    try {
      await mkdir(projectDir, { recursive: true });
      await mkdir(refsDir, { recursive: true });
      await mkdir(claudeAgentsDir, { recursive: true });

      const managerSkill = join(skillsDir, "SKILL.md");
      const refDoc = join(refsDir, "project.md");
      const charterDoc = join(projectDir, "CHARTER.md");
      const projectAgents = join(projectDir, "AGENTS.md");
      const envSecret = join(projectDir, ".env");
      const outsideSecret = join(outsideDir, "escape.md");
      const symlinkEscape = join(projectDir, "link.md");

      const managerBody = [
        "# Manager",
        "Read [project guide](references/project.md#mandate) and [missing](references/none.md).",
        "```md",
        "Keep [fenced](references/project.md) untouched.",
        "```",
      ].join("\n");
      await writeFile(refDoc, "# Ref");
      await writeFile(managerSkill, `---\nname: manager\n---\n\n${managerBody}\n`);
      await writeFile(join(claudeAgentsDir, "manager.md"), `---\nname: manager\n---\n\n${managerBody}\n`);
      await writeFile(charterDoc, "---\nauthor: test\n---\n\n# Bot Charter\nOwn this project.");
      await writeFile(projectAgents, "# Repo Mandate\nProject-wide rules.");
      await writeFile(envSecret, "SECRET=123");
      await writeFile(outsideSecret, "OUTSIDE_SECRET_TEXT");
      await symlink(outsideSecret, symlinkEscape);

      const fake = createFakePaseo();
      const service = makeService();
      try {
        const { bot } = await service.createBot(
          {
            name: "ProjectBot",
            workspaceDir: projectDir,
            ruleFiles: [managerSkill, charterDoc, projectAgents, envSecret, symlinkEscape],
            injectRuleFiles: true,
            claudeAgent: "manager",
            instructions: "Short standing note.",
          },
          fake.paseo,
        );
        expect(bot?.injectRuleFiles).toBe(true);
        expect(bot?.claudeAgent).toBe("manager");
        const ensured = await service.ensureMainSession(bot!.id, fake.paseo);
        expect(ensured.ok).toBe(true);

        const makeOpenReq = (overrides: Record<string, unknown>) =>
          ({
            agentId: ensured.agentId!,
            workspaceId: ensured.workspaceId!,
            provider: "antigravity",
            cwd: projectDir,
            reason: "create",
            purpose: "interactive",
            background: false,
            title: "ProjectBot",
            labels: {},
            metadata: { [ASK_INBOX_BOT_ID_META_KEY]: bot!.id },
            env: {},
            tools: [],
            mcpServers: {},
            appendSystemPrompt: [],
            capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [], mcpServers: true },
            ...overrides,
          }) as unknown as PluginSessionOpenRequest;

        // 1. Antigravity (including extended provider instances) & omp-work:
        //    injects manager + charter with relocated links, skips native cwd AGENTS.md, blocks secrets & escapes.
        const agyOpen = await service.attachToAgentOpen(makeOpenReq({ provider: "antigravity" }));
        expect(agyOpen.appendSystemPrompt).toHaveLength(2);
        const agyRules = agyOpen.appendSystemPrompt![1]!;
        expect(agyRules).toContain(BOT_RULE_FILES_MARKER);
        expect(agyRules).toContain("# Manager");
        expect(agyRules).toContain(`[project guide](${await realpath(refDoc)}#mandate)`);
        expect(agyRules).toContain("[missing](references/none.md)");
        expect(agyRules).toContain("Keep [fenced](references/project.md) untouched.");
        expect(agyRules).toContain("# Bot Charter");
        expect(agyRules).not.toContain("# Repo Mandate");
        expect(agyRules).not.toContain("SECRET=123");
        expect(agyRules).not.toContain("OUTSIDE_SECRET_TEXT");
        expect(agyRules).not.toContain("name: manager");

        // Idempotent on repeat open.
        const agySecond = await service.attachToAgentOpen(agyOpen);
        expect(agySecond.appendSystemPrompt).toHaveLength(2);

        const agyWorkOpen = await service.attachToAgentOpen(makeOpenReq({ provider: "antigravity-work" }));
        expect(agyWorkOpen.appendSystemPrompt![1]).not.toContain("# Repo Mandate");
        const ompWorkOpen = await service.attachToAgentOpen(makeOpenReq({ provider: "omp-work" }));
        expect(ompWorkOpen.appendSystemPrompt![1]).not.toContain("# Repo Mandate");

        // 2. Codex: skips native cwd AGENTS.md when no non-empty AGENTS.override.md exists.
        const codexOpen = await service.attachToAgentOpen(makeOpenReq({ provider: "codex-alt" }));
        expect(codexOpen.appendSystemPrompt![1]).toContain("# Manager");
        expect(codexOpen.appendSystemPrompt![1]).not.toContain("# Repo Mandate");

        // 3. Claude agent.create.before stamps --agent manager + provider stamp + per-session rule-inject eligibility.
        const createReq = {
          config: { provider: "claude" as const, cwd: projectDir, providerOptions: { fast_mode: true } },
          metadata: { [ASK_INBOX_BOT_ID_META_KEY]: bot!.id },
          workspaceId: ensured.workspaceId!,
        };
        const stampedCreate = await service.attachToAgentCreate(createReq);
        expect((stampedCreate.config.providerOptions as Record<string, unknown>)?.extraArgs).toEqual({
          agent: "manager",
        });
        expect(stampedCreate.metadata?.[ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY]).toEqual({
          agent: "manager",
          provider: "claude",
        });
        expect(stampedCreate.metadata?.[ASK_INBOX_BOT_RULE_INJECT_META_KEY]).toBe(true);

        const claudeStampedOpen = await service.attachToAgentOpen(
          makeOpenReq({
            provider: "claude",
            metadata: stampedCreate.metadata,
          }),
          fake.paseo,
        );
        const claudeStampedRules = claudeStampedOpen.appendSystemPrompt![1]!;
        expect(claudeStampedRules).not.toContain("# Manager");
        expect(claudeStampedRules).not.toContain(BOT_ROLE_PRECEDENCE_MARKER);
        expect(claudeStampedRules).toContain("# Bot Charter");
        expect(claudeStampedRules).toContain("# Repo Mandate");

        // 4. Provider round-trip (Claude -> Codex -> Claude) invalidates the stale create-time --agent stamp
        //    so returning to Claude restores manager/SKILL.md + precedence header even before metadata flush finishes.
        const roundTripAgent = fake.agents.get(ensured.agentId!)!;
        roundTripAgent.metadata = { ...(stampedCreate.metadata ?? {}) };
        await service.attachToAgentOpen(
          makeOpenReq({
            provider: "codex-alt",
            reason: "resume",
            metadata: stampedCreate.metadata,
          }),
          fake.paseo,
        );
        await Promise.resolve();
        expect(roundTripAgent.metadata[ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY]).toBeUndefined();

        const claudeReturnOpen = await service.attachToAgentOpen(
          makeOpenReq({
            provider: "claude",
            reason: "resume",
            metadata: stampedCreate.metadata,
          }),
          fake.paseo,
        );
        const claudeReturnRules = claudeReturnOpen.appendSystemPrompt![1]!;
        expect(claudeReturnRules).toContain(BOT_ROLE_PRECEDENCE_MARKER);
        expect(claudeReturnRules).toContain("# Manager");
        expect(claudeReturnRules).toContain("# Repo Mandate");

        // 5. Explicit caller extraArgs.agent and child/scheduled/non-Bot sessions in the same workspace are untouched.
        const explicitAgentReq = await service.attachToAgentCreate({
          config: { provider: "claude" as const, cwd: projectDir, providerOptions: { extraArgs: { agent: "custom" } } },
          metadata: { [ASK_INBOX_BOT_ID_META_KEY]: bot!.id },
          workspaceId: ensured.workspaceId!,
        });
        expect((explicitAgentReq.config.providerOptions as Record<string, unknown>)?.extraArgs).toEqual({
          agent: "custom",
        });
        const childOrScheduleInBotWorkspace = await service.attachToAgentCreate({
          config: { provider: "claude" as const, cwd: projectDir },
          metadata: {},
          workspaceId: ensured.workspaceId!,
        });
        expect(childOrScheduleInBotWorkspace.config.providerOptions).toBeUndefined();
        expect(childOrScheduleInBotWorkspace.metadata?.[ASK_INBOX_BOT_RULE_INJECT_META_KEY]).toBeUndefined();
        const foreignReq = await service.attachToAgentCreate({
          config: { provider: "claude" as const, cwd: projectDir },
          metadata: { "personal-assistants.memory-extractor": "x" },
          workspaceId: ensured.workspaceId!,
        });
        expect(foreignReq.config.providerOptions).toBeUndefined();

        // 6. Per-session eligibility protects warm cache even when pre-migration session is already in the same cwd,
        //    and keeps rules active on stamped sessions even after bot.workspaceDir changes later.
        const sameDirPreMigrationRefresh = await service.attachToAgentOpen(
          makeOpenReq({ cwd: projectDir, reason: "refresh" }),
        );
        expect(sameDirPreMigrationRefresh.appendSystemPrompt).toEqual(["Short standing note."]);

        const optedOutSessionOpen = await service.attachToAgentOpen(
          makeOpenReq({
            cwd: projectDir,
            reason: "resume",
            metadata: {
              [ASK_INBOX_BOT_ID_META_KEY]: bot!.id,
              [ASK_INBOX_BOT_RULE_INJECT_META_KEY]: false,
            },
          }),
        );
        expect(optedOutSessionOpen.appendSystemPrompt).toEqual(["Short standing note."]);

        const relocatedDir = join(rootDir, "relocated-project");
        await mkdir(relocatedDir, { recursive: true });
        await service.updateBot({ botId: bot!.id, workspaceDir: relocatedDir }, fake.paseo);
        const stampedAfterDirChange = await service.attachToAgentOpen(
          makeOpenReq({
            cwd: projectDir,
            reason: "resume",
            metadata: {
              [ASK_INBOX_BOT_ID_META_KEY]: bot!.id,
              [ASK_INBOX_BOT_RULE_INJECT_META_KEY]: true,
            },
          }),
        );
        expect(stampedAfterDirChange.appendSystemPrompt).toHaveLength(2);
        expect(stampedAfterDirChange.appendSystemPrompt![1]).toContain("# Manager");
      } finally {
        await service.dispose();
      }
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  test("dynamic rule injection enforces Codex override precedence, Claude project-agent precedence, binary and size guards", async () => {
    const projectDir = join(rootDir, "precedence-project");
    const projectClaudeAgentsDir = join(projectDir, ".claude", "agents");
    const userClaudeAgentsDir = join(rootDir, ".claude", "agents");
    await mkdir(projectClaudeAgentsDir, { recursive: true });
    await mkdir(userClaudeAgentsDir, { recursive: true });

    const agentsFile = join(projectDir, "AGENTS.md");
    const overrideFile = join(projectDir, "AGENTS.override.md");
    const userRoleCopy = join(projectDir, "USER_MANAGER_COPY.md");
    const projectRoleCopy = join(projectDir, "PROJECT_MANAGER_COPY.md");
    const binaryRule = join(projectDir, "BINARY.md");
    const oversizedRule = join(projectDir, "OVERSIZED.md");

    await writeFile(agentsFile, "# Base Repo Rules\nMust stay injected for Codex when override exists.");
    await writeFile(overrideFile, "# Override Rules\nCodex natively loads only this file.");
    await writeFile(join(userClaudeAgentsDir, "manager.md"), "# User Manager Role\nUser-level definition.");
    await writeFile(join(projectClaudeAgentsDir, "manager.md"), "# Project Manager Role\nProject-level wins.");
    await writeFile(userRoleCopy, "# User Manager Role\nUser-level definition.");
    await writeFile(projectRoleCopy, "# Project Manager Role\nProject-level wins.");
    await writeFile(binaryRule, Buffer.from("Safe header\0binary payload"));
    await writeFile(oversizedRule, "A".repeat(MAX_INJECTED_RULE_FILE_BYTES + 128));

    const fake = createFakePaseo();
    const service = makeService();
    try {
      const { bot } = await service.createBot(
        {
          name: "GuardBot",
          workspaceDir: projectDir,
          ruleFiles: [agentsFile, overrideFile, userRoleCopy, projectRoleCopy, binaryRule, oversizedRule],
          injectRuleFiles: true,
          claudeAgent: "manager",
        },
        fake.paseo,
      );
      const ensured = await service.ensureMainSession(bot!.id, fake.paseo);

      const baseOpen = (provider: string, metadata: Record<string, unknown>) =>
        ({
          agentId: ensured.agentId!,
          workspaceId: ensured.workspaceId!,
          provider,
          cwd: projectDir,
          reason: "create",
          purpose: "interactive",
          background: false,
          title: "GuardBot",
          labels: {},
          metadata,
          env: {},
          tools: [],
          mcpServers: {},
          appendSystemPrompt: [],
          capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [], mcpServers: true },
        }) as unknown as PluginSessionOpenRequest;

      // Codex with non-empty AGENTS.override.md: deduplicates AGENTS.override.md ONLY, keeps AGENTS.md,
      // and rejects binary / oversized files.
      const codexOpen = await service.attachToAgentOpen(
        baseOpen("codex", {
          [ASK_INBOX_BOT_ID_META_KEY]: bot!.id,
          [ASK_INBOX_BOT_RULE_INJECT_META_KEY]: true,
        }),
      );
      const codexRules = codexOpen.appendSystemPrompt![0]!;
      expect(codexRules).toContain("# Base Repo Rules");
      expect(codexRules).not.toContain("# Override Rules");
      expect(codexRules).not.toContain("Safe header");
      expect(codexRules).not.toContain("AAAA".repeat(100));
      const health = async () => JSON.parse(await readFile(join(dataDir, "bot-bootstrap-health.json"), "utf8"));
      expect((await health()).issues).toEqual(["skipped_rule", "oversized_rule"]);
      const now = Date.now;
      let elapsed = 0;
      try {
        Date.now = () => (elapsed += 10_000);
        const timedOut = await service.attachToAgentOpen(baseOpen("codex", { [ASK_INBOX_BOT_ID_META_KEY]: bot!.id }));
        expect(timedOut.appendSystemPrompt).toEqual([]);
        expect((await health()).issues).toEqual(["timeout"]);
      } finally {
        Date.now = now;
      }
      await writeFile(binaryRule, "Fixed");
      await writeFile(oversizedRule, "Small");
      await service.attachToAgentOpen(baseOpen("codex", { [ASK_INBOX_BOT_ID_META_KEY]: bot!.id }));
      expect((await health()).issues).toEqual([]);

      // Claude with stamped --agent manager: project `.claude/agents/manager.md` wins over `~/.claude/agents/manager.md`,
      // so projectRoleCopy is deduplicated while userRoleCopy stays injected.
      const claudeOpen = await service.attachToAgentOpen(
        baseOpen("claude", {
          [ASK_INBOX_BOT_ID_META_KEY]: bot!.id,
          [ASK_INBOX_BOT_RULE_INJECT_META_KEY]: true,
          [ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY]: { agent: "manager", provider: "claude" },
        }),
      );
      const claudeRules = claudeOpen.appendSystemPrompt![0]!;
      expect(claudeRules).not.toContain("# Project Manager Role");
      expect(claudeRules).toContain("# User Manager Role");
    } finally {
      await service.dispose();
    }
  });

  test("createSideTopic supports atomic initialPrompt with deterministic recovery and onAgentCreated skips follow-up sibling guard", async () => {
    const fake = createFakePaseo();
    const service = new BotService({
      dataDir,
      getHostIdentity: () => ({ serverId: "srv-1", hostLabel: "Host-1" }),
      getConfig: () => DEFAULT_ASK_INBOX_CONFIG,
    });
    try {
      const created = await service.createBot({ name: "Flow", primary: true }, fake.paseo);
      expect(created.ok).toBe(true);
      const botId = created.bot!.id;
      const ensured = await service.ensureMainSession(botId, fake.paseo);
      expect(ensured.ok).toBe(true);
      expect(service.findActiveBotIdForAgent(ensured.agentId!)).toBe(botId);

      // Atomic initialPrompt + deterministic caller-selected agentId recovery.
      const topicId = "11111111-1111-5111-8111-111111111111";
      const first = await service.createSideTopic(botId, "跨层假设冲突", fake.paseo, {
        agentId: topicId,
        idempotencyKey: "ask-inbox:follow-up-topic:test",
        initialPrompt: "还有哪些跨模块假设冲突？",
        clientMessageId: "22222222-2222-5222-8222-222222222222",
      });
      expect(first.ok).toBe(true);
      expect(first.agentId).toBe(topicId);
      const createCall = fake.createdAgentCalls.find((c) => c.agentId === topicId);
      expect(createCall?.prompt).toBe("还有哪些跨模块假设冲突？");
      expect(createCall?.clientMessageId).toBe("22222222-2222-5222-8222-222222222222");
      expect(createCall?.idempotencyKey).toBe("ask-inbox:follow-up-topic:test");

      const callsBeforeReplay = fake.createdAgentCalls.length;
      const replay = await service.createSideTopic(botId, "跨层假设冲突", fake.paseo, {
        agentId: topicId,
        idempotencyKey: "ask-inbox:follow-up-topic:test",
        initialPrompt: "还有哪些跨模块假设冲突？",
        clientMessageId: "22222222-2222-5222-8222-222222222222",
      });
      expect(replay.ok).toBe(true);
      expect(replay.agentId).toBe(topicId);
      expect(replay.deduplicated).toBe(true);
      expect(fake.createdAgentCalls.length).toBe(callsBeforeReplay);

      // Non-Bot follow-up sibling created in the Bot's workspace must NOT be auto-adopted as a Bot topic.
      fake.agents.set("sibling-1", {
        id: "sibling-1",
        workspaceId: ensured.workspaceId!,
        cwd: "/tmp/ws",
        title: "Sibling",
        status: "running",
        archivedAt: null,
        metadata: { [ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY]: true },
        timelineEntries: [],
      });
      await service.onAgentCreated(
        {
          id: "sibling-1",
          workspaceId: ensured.workspaceId!,
          background: false,
          archivedAt: null,
          metadata: { [ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY]: true },
        },
        fake.paseo,
      );
      expect(service.findActiveBotIdForAgent("sibling-1")).toBeNull();
      const snapshot = await service.getSnapshot();
      expect(snapshot.bots.find((b) => b.id === botId)?.sideTopicAgentIds).not.toContain("sibling-1");
    } finally {
      await service.dispose();
    }
  });

  test("onAgentCreated fails closed when labels are omitted and refresh() fails, then rejects scheduled runs and adopts ordinary tabs after recovery (E18)", async () => {
    const fake = createFakePaseo();
    const service = makeService();
    try {
      const { bot } = await service.createBot({ name: "Flow", primary: true }, fake.paseo);
      const main = await service.ensureMainSession(bot!.id, fake.paseo);
      // Also exercise the imported-main workspace exposure widened by #180.
      fake.agents.get(main.agentId!)!.workspaceId = "wks-imported-e18";
      await service.bindWorkspaces(fake.paseo);

      const schedFailId = "sched-run-refresh-fail";
      fake.agents.set(schedFailId, {
        id: schedFailId,
        workspaceId: "wks-imported-e18",
        cwd: rootDir,
        title: "Scheduled Audit",
        status: "running",
        archivedAt: null,
        background: false,
        labels: { "paseo.schedule-id": "sched-daily" },
        metadata: { original: true },
        timelineEntries: [],
      });

      let refreshShouldFail = true;
      const flakyPaseo = {
        ...fake.paseo,
        agents: {
          ...fake.paseo.agents,
          ref: (id: string) => {
            const inner = fake.paseo.agents.ref(id);
            return {
              ...inner,
              async refresh() {
                if (refreshShouldFail) throw new Error("daemon transient timeout");
                return inner.refresh();
              },
            };
          },
        },
      } as typeof fake.paseo;

      // Failure path: event omits labels (`undefined`) and refresh() throws -> MUST fail closed.
      await service.onAgentCreated(
        { id: schedFailId, workspaceId: "wks-imported-e18", background: false, parentAgentId: null, metadata: { original: true } },
        flakyPaseo,
      );
      expect((await service.getSnapshot()).bots[0]?.sideTopicAgentIds).not.toContain(schedFailId);
      expect(fake.agents.get(schedFailId)?.metadata["bot-identity.role"]).toBeUndefined();

      // Same-session recovery: refresh() succeeds -> scheduled task is still blocked by label,
      // while an ordinary native '+' tab in the same workspace IS adopted.
      refreshShouldFail = false;
      await service.onAgentCreated(
        { id: schedFailId, workspaceId: "wks-imported-e18", background: false, parentAgentId: null, metadata: { original: true } },
        flakyPaseo,
      );
      expect((await service.getSnapshot()).bots[0]?.sideTopicAgentIds).not.toContain(schedFailId);
      expect(fake.agents.get(schedFailId)?.metadata["bot-identity.role"]).toBeUndefined();

      const ordinaryTabId = "native-tab-after-recovery";
      fake.agents.set(ordinaryTabId, {
        id: ordinaryTabId,
        workspaceId: "wks-imported-e18",
        cwd: rootDir,
        title: "New chat",
        status: "idle",
        archivedAt: null,
        background: false,
        labels: {},
        metadata: {},
        timelineEntries: [],
      });
      await service.onAgentCreated(
        { id: ordinaryTabId, workspaceId: "wks-imported-e18", background: false, parentAgentId: null, metadata: {} },
        flakyPaseo,
      );
      expect((await service.getSnapshot()).bots[0]?.sideTopicAgentIds).toContain(ordinaryTabId);
      expect(fake.agents.get(ordinaryTabId)?.metadata["bot-identity.role"]).toBe("resident");
    } finally {
      await service.dispose();
    }
  });

  test("onAgentCreated and attachToAgentOpen never hijack another Bot's side topic while still adopting own claimed drafts and plain tabs (E19)", async () => {
    const fake = createFakePaseo();
    const service = makeService();
    try {
      const { bot: botA } = await service.createBot(
        { name: "Alpha", instructions: "Alpha instructions.", primary: true },
        fake.paseo,
      );
      const { bot: botB } = await service.createBot(
        { name: "Beta", instructions: "Beta instructions." },
        fake.paseo,
      );
      const mainA = await service.ensureMainSession(botA!.id, fake.paseo);
      const wsA = fake.agents.get(mainA.agentId!)!.workspaceId!;

      // Foreign side topic belonging to Bot B appearing in Bot A's workspace.
      const foreignTopicId = "foreign-bot-b-topic";
      const foreignMetadata = {
        "bot-identity.id": `ask-inbox:${botB!.id}`,
        "bot-identity.role": "resident",
        [ASK_INBOX_BOT_ID_META_KEY]: botB!.id,
        [ASK_INBOX_BOT_THREAD_META_KEY]: "topic",
      };
      fake.agents.set(foreignTopicId, {
        id: foreignTopicId,
        workspaceId: wsA,
        cwd: rootDir,
        title: "Beta topic",
        status: "idle",
        archivedAt: null,
        background: false,
        labels: {},
        metadata: { ...foreignMetadata },
        timelineEntries: [],
      });
      await service.onAgentCreated(fake.agents.get(foreignTopicId)!, fake.paseo);

      // Foreign side topic carrying only ask-inbox.bot-id (without bot-identity.id) must also stay unhijacked.
      const foreignPartialId = "foreign-bot-b-partial";
      fake.agents.set(foreignPartialId, {
        id: foreignPartialId,
        workspaceId: wsA,
        cwd: rootDir,
        title: "Beta partial topic",
        status: "idle",
        archivedAt: null,
        background: false,
        labels: {},
        metadata: {
          [ASK_INBOX_BOT_ID_META_KEY]: botB!.id,
          [ASK_INBOX_BOT_THREAD_META_KEY]: "topic",
        },
        timelineEntries: [],
      });
      await service.onAgentCreated(fake.agents.get(foreignPartialId)!, fake.paseo);

      // Foreign topic without ask-inbox.bot-id but with bot-identity.id for Bot B must not receive Bot A's instructions at open.
      const openedForeign = await service.attachToAgentOpen(
        {
          agentId: "foreign-open-only",
          workspaceId: wsA,
          cwd: rootDir,
          provider: "claude",
          reason: "create",
          purpose: "interactive",
          background: false,
          labels: {},
          metadata: {
            "bot-identity.id": `ask-inbox:${botB!.id}`,
            "bot-identity.role": "resident",
            [ASK_INBOX_BOT_THREAD_META_KEY]: "topic",
          },
          appendSystemPrompt: [],
          tools: [],
          env: {},
          mcpServers: {},
        } as never,
        fake.paseo,
      );
      expect(openedForeign.appendSystemPrompt).toEqual([]);

      // Foreign draft markers (with or without foreign topic metadata) must never transfer ownership to Bot A.
      for (const [caseId, meta] of [
        ["foreign-draft-only", { [ASK_INBOX_BOT_DRAFT_META_KEY]: { botId: botB!.id } }],
        ["foreign-both", { ...foreignMetadata, [ASK_INBOX_BOT_DRAFT_META_KEY]: { botId: botB!.id } }],
        ["foreign-local-marker", { ...foreignMetadata, [ASK_INBOX_BOT_DRAFT_META_KEY]: { botId: botA!.id } }],
      ] as const) {
        const created = await service.attachToAgentCreate({
          config: { provider: "claude", cwd: rootDir },
          metadata: { ...meta },
          workspaceId: wsA,
        });
        const opened = await service.attachToAgentOpen(
          {
            agentId: caseId,
            workspaceId: wsA,
            cwd: rootDir,
            provider: "claude",
            reason: "create",
            purpose: "interactive",
            background: false,
            labels: {},
            metadata: { ...(created.metadata ?? {}) },
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          } as never,
          fake.paseo,
        );
        expect(opened.appendSystemPrompt.filter((s) => s.includes("Alpha instructions."))).toEqual([]);
        const agentRow = {
          id: caseId,
          workspaceId: wsA,
          cwd: rootDir,
          title: caseId,
          status: "idle",
          archivedAt: null,
          background: false,
          labels: {},
          metadata: { ...(created.metadata ?? {}) },
          timelineEntries: [],
        };
        fake.agents.set(caseId, agentRow);
        await service.onAgentCreated(agentRow, fake.paseo);
        expect((await service.getSnapshot()).bots.find((b) => b.id === botA!.id)?.sideTopicAgentIds).not.toContain(
          caseId,
        );
      }

      // Paired positive controls: Bot A's own claimed topic AND a plain untagged tab ARE adopted.
      const ownClaimed = await service.attachToAgentCreate({
        config: { provider: "claude", cwd: rootDir },
        metadata: { [ASK_INBOX_BOT_DRAFT_META_KEY]: { botId: botA!.id } },
        workspaceId: wsA,
      });
      const ownTopicId = "own-bot-a-topic";
      fake.agents.set(ownTopicId, {
        id: ownTopicId,
        workspaceId: wsA,
        cwd: rootDir,
        title: "Alpha claimed topic",
        status: "idle",
        archivedAt: null,
        background: false,
        labels: {},
        metadata: { ...(ownClaimed.metadata ?? {}) },
        timelineEntries: [],
      });
      await service.onAgentCreated(fake.agents.get(ownTopicId)!, fake.paseo);

      const plainTabId = "plain-bot-a-tab";
      fake.agents.set(plainTabId, {
        id: plainTabId,
        workspaceId: wsA,
        cwd: rootDir,
        title: "Plain tab",
        status: "idle",
        archivedAt: null,
        background: false,
        labels: {},
        metadata: {},
        timelineEntries: [],
      });
      await service.onAgentCreated(fake.agents.get(plainTabId)!, fake.paseo);

      const snap = await service.getSnapshot();
      const alphaSnap = snap.bots.find((b) => b.id === botA!.id)!;
      expect(alphaSnap.sideTopicAgentIds).not.toContain(foreignTopicId);
      expect(alphaSnap.sideTopicAgentIds).not.toContain(foreignPartialId);
      expect(alphaSnap.sideTopicAgentIds).toContain(ownTopicId);
      expect(alphaSnap.sideTopicAgentIds).toContain(plainTabId);
      expect(fake.agents.get(foreignTopicId)?.metadata[ASK_INBOX_BOT_ID_META_KEY]).toBe(botB!.id);
      expect(fake.agents.get(foreignTopicId)?.metadata["bot-identity.id"]).toBe(`ask-inbox:${botB!.id}`);
      expect(fake.agents.get(foreignPartialId)?.metadata[ASK_INBOX_BOT_ID_META_KEY]).toBe(botB!.id);
    } finally {
      await service.dispose();
    }
  });

  test("stale NO_REPLY card anchor ranks below callId so settled-card store replaces it", () => {
    expect(
      anchorRank({ contentHash: NO_REPLY_ANCHOR_CONTENT_HASH, at: "2026-01-01T00:00:00Z" }),
    ).toBe(0);
    expect(anchorRank({ callId: "call-1" })).toBe(2);
  });
});
