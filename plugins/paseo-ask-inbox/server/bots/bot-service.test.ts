import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  ASK_INBOX_BOT_ID_META_KEY,
  ASK_INBOX_BOT_THREAD_META_KEY,
} from "../../shared/bots";
import { anchorRank, NO_REPLY_ANCHOR_CONTENT_HASH } from "../../shared/ask-card";
import { DEFAULT_ASK_INBOX_CONFIG } from "../../shared/settings";
import { BotService } from "./bot-service";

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
}) {
  const agents = new Map<string, FakeAgent>();
  const workspaces = new Map<string, FakeWorkspace>();
  const createdAgentCalls: Array<Record<string, unknown>> = [];
  let wsSeq = 1;
  let failNextCreate = options?.failNextAgentCreate ?? false;

  const paseo = {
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
          const agent = agents.get(agentId);
          return agent ? { agent, project: null } : null;
        },
        update: async (patch: { title?: string }) => {
          const agent = agents.get(agentId);
          if (agent && patch.title) agent.title = patch.title;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          const agent = agents.get(agentId);
          if (!agent) return;
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete agent.metadata[key];
            else agent.metadata[key] = value;
          }
        },
        archive: async () => {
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
          name: "Flow",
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

      // Synchronous attachToAgentOpen injects instructions once and never duplicates during coexistence.
      const baseOpenReq = {
        agentId: ensured.agentId!,
        workspaceId: ensured.workspaceId!,
        provider: "demo-provider",
        cwd: "/tmp",
        reason: "create",
        purpose: "interactive",
        background: false,
        title: "Flow",
        labels: {},
        metadata: { [ASK_INBOX_BOT_ID_META_KEY]: botId },
        env: {},
        tools: [],
        mcpServers: {},
        appendSystemPrompt: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [], mcpServers: true },
      } as unknown as PluginSessionOpenRequest;

      const firstOpen = service.attachToAgentOpen(baseOpenReq);
      expect(firstOpen.appendSystemPrompt).toEqual(["Follow workspace charter."]);
      const secondOpen = service.attachToAgentOpen(firstOpen);
      expect(secondOpen.appendSystemPrompt).toEqual(["Follow workspace charter."]);

      // Changing workspaceDir clears cached workspaceId so subsequent topics bind to the new directory.
      const newDir = join(rootDir, "custom-project");
      await mkdir(newDir, { recursive: true });
      const updated = await service.updateBot({ botId, workspaceDir: newDir }, fake.paseo);
      expect(updated.ok).toBe(true);
      expect(updated.workspaceRebound).toBe(true);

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
      const { bot } = await service.createBot({ name: "Flow" }, fake.paseo);
      const ensured = await service.ensureMainSession(bot!.id, fake.paseo);
      const oldMainId = ensured.agentId!;

      // Failure during new-session creation must keep oldMainId live and unarchived.
      fake.setFailNextCreate(true);
      const failedRotate = await service.rotateMainSession(bot!.id, fake.paseo);
      expect(failedRotate.ok).toBe(false);
      expect(fake.agents.get(oldMainId)?.archivedAt).toBeNull();
      expect((await service.getSnapshot()).bots[0]?.mainAgentId).toBe(oldMainId);

      // Successful rotation creates new main, archives old main, clears old primary, and ignores late archive callback.
      const rotated = await service.rotateMainSession(bot!.id, fake.paseo);
      expect(rotated.ok).toBe(true);
      const newMainId = rotated.agentId!;
      expect(newMainId).not.toBe(oldMainId);
      expect(fake.agents.get(oldMainId)?.archivedAt).not.toBeNull();
      expect(fake.agents.get(oldMainId)?.metadata["bot-identity.primary"]).toBeUndefined();
      expect(fake.agents.get(newMainId)?.metadata["bot-identity.primary"]).toBe(true);

      // Late archive callback for oldMainId must NEVER clobber newMainId.
      await service.onAgentArchived(oldMainId);
      const snap = await service.getSnapshot();
      expect(snap.bots[0]?.mainAgentId).toBe(newMainId);
      expect(snap.bots[0]?.historyAgentIds).toContain(oldMainId);
    } finally {
      await service.dispose();
    }
  });

  test("tracks per-agent unread independently, suppresses NO_REPLY, and auto-adopts native tabs in Bot workspace", async () => {
    const fake = createFakePaseo();
    const service = makeService();
    try {
      const { bot } = await service.createBot({ name: "Flow" }, fake.paseo);
      const main = await service.ensureMainSession(bot!.id, fake.paseo);
      const topic = await service.createSideTopic(bot!.id, "Audit", fake.paseo);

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
        { name: "Flow", ruleFiles: [projectDoc, envFile] },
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

  test("lossless legacy import is idempotent and undo restores exact prior metadata without removing personal-assistants keys", async () => {
    const legacyDir = join(paseoHome, "plugin-data", "personal-assistants");
    const legacyBotWs = join(legacyDir, "bots", "primary", "workspace");
    await mkdir(legacyBotWs, { recursive: true });
    await writeFile(join(legacyBotWs, "AGENTS.md"), "# Imported Rules");
    await writeFile(
      join(legacyDir, "assistants.json"),
      JSON.stringify([
        {
          id: "primary",
          primary: true,
          name: "Flow",
          role: "Personal Manager",
          portrait: "diamond",
          color: "#EC9BAD",
          agentConfig: { provider: "demo-provider", model: "demo-model" },
          agentId: "pa-main-1",
          history: ["pa-hist-1"],
          mcpChatWorkspaceId: "wks-pa-1",
          mcpSecondaryChats: ["pa-sec-live", "pa-sec-archived"],
        },
      ]),
    );

    const fake = createFakePaseo();
    fake.agents.set("pa-main-1", {
      id: "pa-main-1",
      workspaceId: "wks-pa-1",
      cwd: legacyBotWs,
      title: "Flow",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "primary" },
      timelineEntries: [],
    });
    fake.agents.set("pa-sec-live", {
      id: "pa-sec-live",
      workspaceId: "wks-pa-1",
      cwd: legacyBotWs,
      title: "Topic Live",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "primary" },
      timelineEntries: [],
    });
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
      expect(detected.items[0]?.alreadyImported).toBe(false);

      const imported1 = await service.importLegacy(fake.paseo);
      expect(imported1.ok).toBe(true);
      expect(imported1.importedCount).toBe(1);
      expect(imported1.bots[0]?.mainAgentId).toBe("pa-main-1");
      expect(imported1.bots[0]?.sideTopicAgentIds).toEqual(["pa-sec-live"]);
      expect(imported1.bots[0]?.historyAgentIds).toContain("pa-sec-archived");
      expect(imported1.bots[0]?.historyAgentIds).toContain("pa-hist-1");
      expect(imported1.bots[0]?.ruleFiles).toContain(join(legacyBotWs, "AGENTS.md"));
      // Preserves personal-assistants.bot-id alongside newly stamped bot-identity.* keys.
      expect(fake.agents.get("pa-main-1")?.metadata["personal-assistants.bot-id"]).toBe("primary");
      expect(fake.agents.get("pa-main-1")?.metadata["bot-identity.id"]).toBe("ask-inbox:primary");
      expect(fake.agents.get("pa-main-1")?.metadata["bot-identity.primary"]).toBe(true);

      // Re-running import is strictly idempotent.
      const imported2 = await service.importLegacy(fake.paseo);
      expect(imported2.importedCount).toBe(0);
      expect(imported2.skippedCount).toBe(1);

      // Undo removes imported records and cleans every stamped key while leaving PA keys & agents untouched.
      const undone = await service.undoLegacyImport(fake.paseo);
      expect(undone.ok).toBe(true);
      expect(undone.removedCount).toBe(1);
      expect((await service.getSnapshot()).bots).toHaveLength(0);
      expect(fake.agents.get("pa-main-1")?.archivedAt).toBeNull();
      expect(fake.agents.get("pa-main-1")?.metadata["personal-assistants.bot-id"]).toBe("primary");
      expect(fake.agents.get("pa-main-1")?.metadata["bot-identity.id"]).toBeUndefined();
      expect(fake.agents.get("pa-main-1")?.metadata[ASK_INBOX_BOT_ID_META_KEY]).toBeUndefined();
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
