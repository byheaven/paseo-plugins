import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginHandlerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  ASK_INBOX_BOT_ID_META_KEY,
  ASK_INBOX_BOT_THREAD_META_KEY,
  DEFAULT_BOT_COLOR,
  DEFAULT_BOT_PORTRAIT,
  MAX_BOT_HISTORY_IDS,
  botIdentityValue,
  botsStoreDocumentSchema,
  summarizeBotRecord,
  type BotAgentConfig,
  type BotClientSummary,
  type BotRecord,
  type BotRuleFilePreview,
  type HostBotsSnapshot,
} from "../../shared/bots";
import { isNoReplyText } from "../../shared/report-blocks";
import type { AskInboxConfig } from "../../shared/settings";
import {
  buildImportedBotRecords,
  detectLegacyAssistants,
  restoreMetadataOnUndoImport,
} from "./legacy-import";
import { expandUserPath, readBotRuleFile } from "./rule-file-reader";

type Paseo = PluginHandlerContext["paseo"];

const BOTS_FILENAME = "bots.json";

class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

function normalizeDirPath(value: string | null | undefined): string {
  if (!value) return "";
  return resolve(value).replace(/[\\/]+$/, "");
}

function slugifyBotId(name: string, existingIds: ReadonlySet<string>): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const base = ascii || `bot-${randomBytes(3).toString("hex")}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `bot-${randomUUID().slice(0, 8)}`;
}

function dedupePushFront(list: readonly string[], item: string, limit: number): string[] {
  const next = [item, ...list.filter((id) => id !== item)];
  return next.slice(0, limit);
}

export interface BotServiceOptions {
  readonly dataDir: string;
  readonly paseoHome?: string;
  readonly getHostIdentity: () => { readonly serverId: string; readonly hostLabel: string };
  readonly getConfig: () => AskInboxConfig;
  readonly now?: () => number;
}

export class BotService {
  private readonly dataDir: string;
  private readonly filePath: string;
  private readonly paseoHome?: string;
  private readonly getHostIdentity: BotServiceOptions["getHostIdentity"];
  private readonly getConfig: BotServiceOptions["getConfig"];
  private readonly now: () => number;
  private readonly instanceId = randomUUID();
  private readonly mutations = new SerialQueue();

  private loaded = false;
  private disposed = false;
  private revision = 0;
  private records: BotRecord[] = [];

  // Synchronous in-memory indices read by `agent.open.before` (zero disk I/O or lock awaits).
  private readonly recordById = new Map<string, BotRecord>();
  private readonly botIdByAgentId = new Map<string, string>();
  private readonly pendingAgentBindings = new Map<string, string>();
  private readonly protectedWorkspaceIds = new Set<string>();
  private readonly lastTurnStartedAtByAgent = new Map<string, number>();

  private legacyMeta = {
    available: false,
    totalCount: 0,
    pendingCount: 0,
    importedCount: 0,
  };
  private readonly listeners = new Set<(snapshot: HostBotsSnapshot) => void>();
  private readonly bootReady: Promise<void>;

  constructor(options: BotServiceOptions) {
    this.dataDir = options.dataDir;
    this.filePath = join(options.dataDir, BOTS_FILENAME);
    this.paseoHome = options.paseoHome;
    this.getHostIdentity = options.getHostIdentity;
    this.getConfig = options.getConfig;
    this.now = options.now ?? Date.now;
    this.bootReady = this.mutations
      .run(async () => {
        await this.loadLocked();
        await this.refreshLegacyMetaLocked();
      })
      .catch(() => {});
  }

  private effectiveWorkspaceDirFor(bot: Pick<BotRecord, "id" | "workspaceDir">): string {
    const custom = bot.workspaceDir.trim();
    if (custom) {
      const expanded = expandUserPath(custom);
      if (expanded) return expanded;
    }
    return join(this.dataDir, "bots", bot.id, "workspace");
  }

  private rebuildMemoryIndices(): void {
    this.recordById.clear();
    this.botIdByAgentId.clear();
    this.protectedWorkspaceIds.clear();
    for (const bot of this.records) {
      this.recordById.set(bot.id, bot);
      if (bot.archivedAtMs !== null) continue;
      if (bot.workspaceId) this.protectedWorkspaceIds.add(bot.workspaceId);
      if (bot.mainAgentId) this.botIdByAgentId.set(bot.mainAgentId, bot.id);
      for (const topicId of bot.sideTopicAgentIds) {
        this.botIdByAgentId.set(topicId, bot.id);
      }
      if (bot.pendingRotation?.newAgentId) {
        this.botIdByAgentId.set(bot.pendingRotation.newAgentId, bot.id);
      }
    }
  }

  private async loadLocked(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const parsed = botsStoreDocumentSchema.safeParse(raw);
      if (parsed.success) {
        this.records = parsed.data.bots;
      } else {
        this.records = [];
      }
    } catch {
      this.records = [];
    }
    this.rebuildMemoryIndices();
  }

  private async saveLocked(): Promise<void> {
    this.rebuildMemoryIndices();
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomBytes(4).toString("hex")}.tmp`;
    const payload = JSON.stringify({ version: 1, bots: this.records }, null, 2);
    await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
    try {
      await rename(tmp, this.filePath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  private async refreshLegacyMetaLocked(): Promise<void> {
    const detected = await detectLegacyAssistants(this.records, this.paseoHome);
    this.legacyMeta = {
      available: detected.available,
      totalCount: detected.totalCount,
      pendingCount: detected.pendingCount,
      importedCount: detected.importedCount,
    };
  }

  private buildSnapshot(): HostBotsSnapshot {
    const { serverId, hostLabel } = this.getHostIdentity();
    const active: BotClientSummary[] = [];
    const archived: BotClientSummary[] = [];
    for (const bot of this.records) {
      const summary = summarizeBotRecord(bot, this.effectiveWorkspaceDirFor(bot));
      if (bot.archivedAtMs !== null) archived.push(summary);
      else active.push(summary);
    }
    active.sort((a, b) => {
      if (a.primary !== b.primary) return a.primary ? -1 : 1;
      if (a.order !== b.order) return a.order - b.order;
      return a.createdAtMs - b.createdAtMs;
    });
    archived.sort((a, b) => (b.archivedAtMs ?? 0) - (a.archivedAtMs ?? 0));
    return {
      serverId,
      hostLabel,
      instanceId: this.instanceId,
      revision: this.revision,
      generatedAtMs: this.now(),
      bots: active,
      archivedBots: archived,
      legacyImport: { ...this.legacyMeta },
      projectRules: [...this.getConfig().projectRules],
    };
  }

  private emitSnapshot(): void {
    this.revision += 1;
    if (this.disposed || this.listeners.size === 0) return;
    const snapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber callback errors.
      }
    }
  }

  /** Synchronous read for idle-archive protection (never awaits disk or Paseo). */
  getProtectedWorkspaceIds(): ReadonlySet<string> {
    return this.protectedWorkspaceIds;
  }

  /** Synchronous read for `agent.open.before`; zero disk I/O, zero same-agent writes, zero double-injection. */
  attachToAgentOpen<T extends PluginSessionOpenRequest>(request: T): T {
    if (request.purpose !== "interactive" || request.background) return request;
    const metaBotId = request.metadata?.[ASK_INBOX_BOT_ID_META_KEY];
    const resolvedBotId =
      (typeof metaBotId === "string" && metaBotId.trim()) ||
      this.pendingAgentBindings.get(request.agentId) ||
      this.botIdByAgentId.get(request.agentId);
    if (!resolvedBotId) return request;

    const bot = this.recordById.get(resolvedBotId);
    if (!bot || bot.archivedAtMs !== null) return request;
    const instructions = bot.instructions.trim();
    if (!instructions) return request;

    const capabilities = (request as { capabilities?: { appendSystemPrompt?: boolean } }).capabilities;
    if (capabilities && capabilities.appendSystemPrompt === false) return request;

    const existing = request.appendSystemPrompt ?? [];
    const alreadyPresent = existing.some(
      (entry) => entry.trim() === instructions || entry.includes(instructions),
    );
    if (alreadyPresent) return request;

    return {
      ...request,
      appendSystemPrompt: [...existing, instructions],
    };
  }

  subscribe(listener: (snapshot: HostBotsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onSettingsChanged(): void {
    this.emitSnapshot();
  }

  async getSnapshot(): Promise<HostBotsSnapshot> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      await this.refreshLegacyMetaLocked();
      return this.buildSnapshot();
    });
  }

  async recoverPendingRotations(paseo: Paseo): Promise<void> {
    await this.bootReady;
    await this.mutations.run(async () => {
      await this.loadLocked();
      let changed = false;
      for (const bot of this.records) {
        const pending = bot.pendingRotation;
        if (!pending) continue;
        if (pending.stage === "creating") {
          const liveNew = await paseo.agents.ref(pending.newAgentId).refresh().catch(() => null);
          if (liveNew?.agent?.id === pending.newAgentId && !liveNew.agent.archivedAt) {
            bot.mainAgentId = pending.newAgentId;
            bot.pendingRotation = { ...pending, stage: "archiving" };
            changed = true;
          } else {
            bot.pendingRotation = null;
            changed = true;
            continue;
          }
        }
        if (bot.pendingRotation?.stage === "archiving") {
          const oldId = bot.pendingRotation.oldAgentId;
          if (oldId && oldId !== bot.mainAgentId) {
            const liveOld = await paseo.agents.ref(oldId).refresh().catch(() => null);
            if (liveOld?.agent?.id === oldId && !liveOld.agent.archivedAt) {
              await paseo.agents.ref(oldId).setMetadata({ "bot-identity.primary": null }).catch(() => {});
              await paseo.agents.ref(oldId).archive().catch(() => {});
            }
            bot.historyAgentIds = dedupePushFront(bot.historyAgentIds, oldId, MAX_BOT_HISTORY_IDS);
            delete bot.unreadByAgent[oldId];
          }
          bot.pendingRotation = null;
          bot.updatedAtMs = this.now();
          changed = true;
        }
      }
      if (changed) {
        await this.saveLocked();
        this.emitSnapshot();
      }
    });
  }

  private async resolveProviderModelSelection(
    agentConfig: BotAgentConfig | null,
    paseo: Paseo,
  ): Promise<{
    provider: string;
    modeId?: string;
    thinkingOptionId?: string;
    options?: Record<string, string | boolean>;
  }> {
    const rawProvider = agentConfig?.provider.trim() ?? "";
    const rawModel = agentConfig?.model?.trim() ?? "";
    let providerModel = "";

    if (rawProvider.includes("/")) {
      const idx = rawProvider.indexOf("/");
      if (idx > 0 && idx < rawProvider.length - 1) {
        providerModel = rawProvider;
      }
    } else if (rawProvider && rawModel) {
      providerModel = `${rawProvider}/${rawModel}`;
    } else {
      const snapshot = await paseo.providers.snapshot().catch(() => null);
      const providers = snapshot?.entries ?? [];
      const targetProvider = rawProvider
        ? providers.find((entry) => entry.provider === rawProvider)
        : providers.find((entry) => entry.enabled && entry.status === "ready") ?? providers[0];
      if (!targetProvider) {
        throw new Error(
          rawProvider
            ? `Provider "${rawProvider}" is not available on this host`
            : "No available agent provider found on this host",
        );
      }
      const selectable = (targetProvider.models ?? []).filter((m) => m.isSelectable !== false);
      const chosenModel =
        selectable.find((m) => m.isDefault)?.id ??
        selectable[0]?.id ??
        targetProvider.models?.[0]?.id;
      if (!chosenModel) {
        throw new Error(`Provider "${targetProvider.provider}" has no selectable model configured`);
      }
      providerModel = `${targetProvider.provider}/${chosenModel}`;
    }

    return {
      provider: providerModel,
      ...(agentConfig?.modeId ? { modeId: agentConfig.modeId } : {}),
      ...(agentConfig?.thinkingOptionId ? { thinkingOptionId: agentConfig.thinkingOptionId } : {}),
      ...(agentConfig?.options ? { options: agentConfig.options } : {}),
    };
  }

  private async ensureBotWorkspaceLocked(bot: BotRecord, paseo: Paseo): Promise<string> {
    const targetDir = this.effectiveWorkspaceDirFor(bot);
    const isDefaultDir = !bot.workspaceDir.trim();
    if (isDefaultDir) {
      await mkdir(targetDir, { recursive: true });
    }

    if (bot.workspaceId) {
      const existing = await paseo.workspaces.ref(bot.workspaceId).refresh().catch(() => null);
      if (
        existing &&
        existing.id === bot.workspaceId &&
        !existing.archivingAt &&
        normalizeDirPath(existing.workspaceDirectory) === normalizeDirPath(targetDir)
      ) {
        return existing.id;
      }
    }

    const created = await paseo.workspaces.create({
      source: { kind: "directory", path: targetDir },
      title: bot.name,
      background: true,
    });
    bot.workspaceId = created.id;
    return created.id;
  }

  private mainMetadataFor(bot: BotRecord): Record<string, JsonValue> {
    return {
      "bot-identity.id": botIdentityValue(bot.id),
      "bot-identity.role": "resident",
      "bot-identity.primary": bot.primary ? true : null,
      [ASK_INBOX_BOT_ID_META_KEY]: bot.id,
      [ASK_INBOX_BOT_THREAD_META_KEY]: "main",
    };
  }

  private topicMetadataFor(bot: BotRecord): Record<string, JsonValue> {
    return {
      "bot-identity.id": botIdentityValue(bot.id),
      "bot-identity.role": "resident",
      [ASK_INBOX_BOT_ID_META_KEY]: bot.id,
      [ASK_INBOX_BOT_THREAD_META_KEY]: "topic",
    };
  }

  async createBot(
    input: {
      name: string;
      portrait?: BotRecord["portrait"];
      color?: string;
      primary?: boolean;
      workspaceDir?: string;
      ruleFiles?: string[];
      instructions?: string;
      projectMatch?: string[];
      agentConfig?: BotAgentConfig | null;
    },
    paseo: Paseo,
  ): Promise<{ ok: boolean; bot?: BotClientSummary; error?: string }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const nowMs = this.now();
      const existingIds = new Set(this.records.map((b) => b.id));
      const id = slugifyBotId(input.name, existingIds);
      const activeBots = this.records.filter((b) => b.archivedAtMs === null);
      const primary = input.primary === true || activeBots.length === 0;
      const nextOrder = this.records.reduce((max, b) => Math.max(max, b.order), -1) + 1;

      if (primary) {
        await this.demoteOtherPrimariesLocked(id, paseo);
      }

      const record: BotRecord = {
        id,
        name: input.name.trim(),
        primary,
        portrait: input.portrait ?? DEFAULT_BOT_PORTRAIT,
        color: input.color ?? DEFAULT_BOT_COLOR,
        workspaceDir: input.workspaceDir?.trim() ?? "",
        workspaceId: null,
        ruleFiles: (input.ruleFiles ?? []).map((p) => p.trim()).filter(Boolean),
        instructions: input.instructions?.trim() ?? "",
        projectMatch: (input.projectMatch ?? []).map((p) => p.trim()).filter(Boolean),
        agentConfig: input.agentConfig ?? null,
        mainAgentId: null,
        sideTopicAgentIds: [],
        historyAgentIds: [],
        unreadByAgent: {},
        viewedAtByAgent: {},
        pendingRotation: null,
        order: nextOrder,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        archivedAtMs: null,
      };
      this.records.push(record);
      await this.saveLocked();
      this.emitSnapshot();
      return { ok: true, bot: summarizeBotRecord(record, this.effectiveWorkspaceDirFor(record)) };
    });
  }

  private async demoteOtherPrimariesLocked(exceptBotId: string, paseo: Paseo): Promise<void> {
    for (const other of this.records) {
      if (other.id === exceptBotId || !other.primary) continue;
      other.primary = false;
      other.updatedAtMs = this.now();
      if (other.mainAgentId) {
        await paseo.agents
          .ref(other.mainAgentId)
          .setMetadata({ "bot-identity.primary": null })
          .catch(() => {});
      }
    }
  }

  async updateBot(
    input: {
      botId: string;
      name?: string;
      portrait?: BotRecord["portrait"];
      color?: string;
      primary?: boolean;
      workspaceDir?: string;
      ruleFiles?: string[];
      instructions?: string;
      projectMatch?: string[];
      agentConfig?: BotAgentConfig | null;
      order?: number;
    },
    paseo: Paseo,
  ): Promise<{ ok: boolean; bot?: BotClientSummary; workspaceRebound?: boolean; error?: string }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === input.botId);
      if (!bot) return { ok: false, error: `未找到 Bot（${input.botId}）` };

      const prevDir = normalizeDirPath(this.effectiveWorkspaceDirFor(bot));
      const prevName = bot.name;
      const prevPrimary = bot.primary;

      if (input.name !== undefined) bot.name = input.name.trim();
      if (input.portrait !== undefined) bot.portrait = input.portrait;
      if (input.color !== undefined) bot.color = input.color;
      if (input.workspaceDir !== undefined) bot.workspaceDir = input.workspaceDir.trim();
      if (input.ruleFiles !== undefined) {
        bot.ruleFiles = input.ruleFiles.map((p) => p.trim()).filter(Boolean);
      }
      if (input.instructions !== undefined) bot.instructions = input.instructions.trim();
      if (input.projectMatch !== undefined) {
        bot.projectMatch = input.projectMatch.map((p) => p.trim()).filter(Boolean);
      }
      if (input.agentConfig !== undefined) bot.agentConfig = input.agentConfig;
      if (input.order !== undefined) bot.order = input.order;

      let workspaceRebound = false;
      const nextDir = normalizeDirPath(this.effectiveWorkspaceDirFor(bot));
      if (nextDir !== prevDir) {
        bot.workspaceId = null;
        workspaceRebound = true;
      }

      if (input.primary === true && !prevPrimary) {
        await this.demoteOtherPrimariesLocked(bot.id, paseo);
        bot.primary = true;
      } else if (input.primary === false && prevPrimary) {
        bot.primary = false;
      }

      bot.updatedAtMs = this.now();
      await this.saveLocked();

      // Sync live main session title and primary metadata best-effort.
      if (bot.mainAgentId) {
        if (bot.name !== prevName) {
          await paseo.agents.ref(bot.mainAgentId).update({ title: bot.name }).catch(() => {});
        }
        if (bot.primary !== prevPrimary) {
          await paseo.agents
            .ref(bot.mainAgentId)
            .setMetadata({ "bot-identity.primary": bot.primary ? true : null })
            .catch(() => {});
        }
      }

      this.emitSnapshot();
      return {
        ok: true,
        bot: summarizeBotRecord(bot, this.effectiveWorkspaceDirFor(bot)),
        workspaceRebound,
      };
    });
  }

  async archiveBot(botId: string, paseo: Paseo): Promise<{ ok: boolean; error?: string }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId);
      if (!bot) return { ok: false, error: `未找到 Bot（${botId}）` };
      const wasPrimary = bot.primary;
      bot.archivedAtMs = this.now();
      bot.primary = false;
      bot.unreadByAgent = {};
      bot.updatedAtMs = this.now();

      if (bot.mainAgentId && wasPrimary) {
        await paseo.agents
          .ref(bot.mainAgentId)
          .setMetadata({ "bot-identity.primary": null })
          .catch(() => {});
      }

      if (wasPrimary) {
        const replacement = this.records
          .filter((entry) => entry.archivedAtMs === null)
          .sort((a, b) => a.order - b.order)[0];
        if (replacement) {
          replacement.primary = true;
          replacement.updatedAtMs = this.now();
          if (replacement.mainAgentId) {
            await paseo.agents
              .ref(replacement.mainAgentId)
              .setMetadata({ "bot-identity.primary": true })
              .catch(() => {});
          }
        }
      }

      await this.saveLocked();
      this.emitSnapshot();
      return { ok: true };
    });
  }

  async restoreBot(
    botId: string,
    paseo: Paseo,
  ): Promise<{ ok: boolean; bot?: BotClientSummary; error?: string }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId);
      if (!bot) return { ok: false, error: `未找到 Bot（${botId}）` };
      bot.archivedAtMs = null;
      const hasPrimary = this.records.some((entry) => entry.archivedAtMs === null && entry.primary);
      if (!hasPrimary) {
        bot.primary = true;
        if (bot.mainAgentId) {
          await paseo.agents
            .ref(bot.mainAgentId)
            .setMetadata({ "bot-identity.primary": true })
            .catch(() => {});
        }
      }
      bot.updatedAtMs = this.now();
      await this.saveLocked();
      this.emitSnapshot();
      return { ok: true, bot: summarizeBotRecord(bot, this.effectiveWorkspaceDirFor(bot)) };
    });
  }

  async ensureMainSession(
    botId: string,
    paseo: Paseo,
  ): Promise<{
    ok: boolean;
    agentId?: string;
    workspaceId?: string | null;
    created?: boolean;
    error?: string;
  }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId && entry.archivedAtMs === null);
      if (!bot) return { ok: false, error: `未找到可用 Bot（${botId}）` };

      if (bot.mainAgentId) {
        const refreshed = await paseo.agents.ref(bot.mainAgentId).refresh().catch(() => null);
        const live = refreshed?.agent;
        if (live && live.id === bot.mainAgentId && !live.archivedAt) {
          const resumable =
            live.status !== "closed" || Boolean(live.persistence?.sessionId?.trim());
          if (resumable) {
            if (live.workspaceId && !bot.workspaceId) {
              bot.workspaceId = live.workspaceId;
              await this.saveLocked();
            }
            return {
              ok: true,
              agentId: bot.mainAgentId,
              workspaceId: live.workspaceId ?? bot.workspaceId,
              created: false,
            };
          }
        }
        bot.historyAgentIds = dedupePushFront(bot.historyAgentIds, bot.mainAgentId, MAX_BOT_HISTORY_IDS);
        bot.mainAgentId = null;
      }

      const workspaceId = await this.ensureBotWorkspaceLocked(bot, paseo);
      const config = await this.resolveProviderModelSelection(bot.agentConfig, paseo);
      const newAgentId = randomUUID();
      this.pendingAgentBindings.set(newAgentId, bot.id);
      try {
        const handle = await paseo.workspaces.ref(workspaceId).agents.create({
          agentId: newAgentId,
          idempotencyKey: `ask-inbox:bot-main:${bot.id}:${newAgentId}`,
          config,
          title: bot.name,
          background: false,
          metadata: this.mainMetadataFor(bot),
        });
        bot.mainAgentId = handle.id;
        bot.updatedAtMs = this.now();
        await this.saveLocked();
        this.emitSnapshot();
        return { ok: true, agentId: handle.id, workspaceId, created: true };
      } finally {
        this.pendingAgentBindings.delete(newAgentId);
      }
    });
  }

  async rotateMainSession(
    botId: string,
    paseo: Paseo,
  ): Promise<{
    ok: boolean;
    agentId?: string;
    previousAgentId?: string | null;
    workspaceId?: string | null;
    error?: string;
  }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId && entry.archivedAtMs === null);
      if (!bot) return { ok: false, error: `未找到可用 Bot（${botId}）` };

      const oldAgentId = bot.mainAgentId;
      const opId = randomUUID();
      const newAgentId = randomUUID();
      const workspaceId = await this.ensureBotWorkspaceLocked(bot, paseo);
      const config = await this.resolveProviderModelSelection(bot.agentConfig, paseo);

      bot.pendingRotation = {
        opId,
        oldAgentId,
        newAgentId,
        stage: "creating",
        startedAtMs: this.now(),
      };
      await this.saveLocked();
      this.pendingAgentBindings.set(newAgentId, bot.id);

      let createdId: string;
      try {
        const handle = await paseo.workspaces.ref(workspaceId).agents.create({
          agentId: newAgentId,
          idempotencyKey: `ask-inbox:bot-rotate:${opId}`,
          config,
          title: bot.name,
          background: false,
          metadata: this.mainMetadataFor(bot),
        });
        createdId = handle.id;
      } catch (error) {
        bot.pendingRotation = null;
        await this.saveLocked();
        return {
          ok: false,
          error: error instanceof Error ? error.message : "创建新主会话失败",
        };
      } finally {
        this.pendingAgentBindings.delete(newAgentId);
      }

      bot.mainAgentId = createdId;
      bot.pendingRotation = {
        opId,
        oldAgentId,
        newAgentId: createdId,
        stage: "archiving",
        startedAtMs: bot.pendingRotation.startedAtMs,
      };
      bot.updatedAtMs = this.now();
      await this.saveLocked();
      this.emitSnapshot();

      if (oldAgentId && oldAgentId !== createdId) {
        await paseo.agents
          .ref(oldAgentId)
          .setMetadata({ "bot-identity.primary": null })
          .catch(() => {});
        await paseo.agents.ref(oldAgentId).archive().catch(() => {});
        bot.historyAgentIds = dedupePushFront(bot.historyAgentIds, oldAgentId, MAX_BOT_HISTORY_IDS);
        delete bot.unreadByAgent[oldAgentId];
      }

      bot.pendingRotation = null;
      bot.updatedAtMs = this.now();
      await this.saveLocked();
      this.emitSnapshot();

      return {
        ok: true,
        agentId: createdId,
        previousAgentId: oldAgentId,
        workspaceId,
      };
    });
  }

  async createSideTopic(
    botId: string,
    title: string | undefined,
    paseo: Paseo,
  ): Promise<{ ok: boolean; agentId?: string; workspaceId?: string | null; error?: string }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId && entry.archivedAtMs === null);
      if (!bot) return { ok: false, error: `未找到可用 Bot（${botId}）` };

      const workspaceId = await this.ensureBotWorkspaceLocked(bot, paseo);
      const config = await this.resolveProviderModelSelection(bot.agentConfig, paseo);
      const newAgentId = randomUUID();
      const topicTitle = title?.trim() || `${bot.name} · 旁路话题`;
      this.pendingAgentBindings.set(newAgentId, bot.id);
      try {
        const handle = await paseo.workspaces.ref(workspaceId).agents.create({
          agentId: newAgentId,
          idempotencyKey: `ask-inbox:bot-topic:${bot.id}:${newAgentId}`,
          config,
          title: topicTitle,
          background: false,
          metadata: this.topicMetadataFor(bot),
        });
        bot.sideTopicAgentIds = dedupePushFront(bot.sideTopicAgentIds, handle.id, 64);
        bot.updatedAtMs = this.now();
        await this.saveLocked();
        this.emitSnapshot();
        return { ok: true, agentId: handle.id, workspaceId };
      } finally {
        this.pendingAgentBindings.delete(newAgentId);
      }
    });
  }

  async archiveSideTopic(
    botId: string,
    agentId: string,
    paseo: Paseo,
  ): Promise<{ ok: boolean; error?: string }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId);
      if (!bot) return { ok: false, error: `未找到 Bot（${botId}）` };
      if (!bot.sideTopicAgentIds.includes(agentId)) {
        return { ok: false, error: "该会话不是当前 Bot 的旁路话题" };
      }
      await paseo.agents.ref(agentId).archive().catch(() => {});
      bot.sideTopicAgentIds = bot.sideTopicAgentIds.filter((id) => id !== agentId);
      bot.historyAgentIds = dedupePushFront(bot.historyAgentIds, agentId, MAX_BOT_HISTORY_IDS);
      delete bot.unreadByAgent[agentId];
      bot.updatedAtMs = this.now();
      await this.saveLocked();
      this.emitSnapshot();
      return { ok: true };
    });
  }

  async markViewed(botId: string, agentId?: string): Promise<{ ok: boolean }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId);
      if (!bot) return { ok: false };
      const nowMs = this.now();
      let changed = false;
      if (agentId) {
        bot.viewedAtByAgent[agentId] = nowMs;
        if (bot.unreadByAgent[agentId]) {
          delete bot.unreadByAgent[agentId];
          changed = true;
        }
      } else {
        for (const id of [bot.mainAgentId, ...bot.sideTopicAgentIds].filter(Boolean) as string[]) {
          bot.viewedAtByAgent[id] = nowMs;
        }
        if (Object.keys(bot.unreadByAgent).length > 0) {
          bot.unreadByAgent = {};
          changed = true;
        }
      }
      if (changed) {
        await this.saveLocked();
        this.emitSnapshot();
      }
      return { ok: true };
    });
  }

  async readRuleFile(
    botId: string,
    requestedPath: string,
    paseo: Paseo,
  ): Promise<BotRuleFilePreview> {
    await this.bootReady;
    const bot = await this.mutations.run(async () => {
      await this.loadLocked();
      return this.records.find((entry) => entry.id === botId) ?? null;
    });
    if (!bot) {
      return {
        ok: false,
        path: requestedPath,
        title: "规则文件",
        relativePath: requestedPath,
        language: "text",
        content: "",
        truncated: false,
        lineCount: 0,
        error: `未找到 Bot（${botId}）`,
      };
    }
    return readBotRuleFile({
      bot,
      requestedPath,
      effectiveWorkspaceDir: this.effectiveWorkspaceDirFor(bot),
      paseo,
      extraAllowedRoots: this.getConfig().extraAllowedRoots,
    });
  }

  async detectLegacy(): Promise<{
    available: boolean;
    items: Awaited<ReturnType<typeof detectLegacyAssistants>>["items"];
  }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const detected = await detectLegacyAssistants(this.records, this.paseoHome);
      this.legacyMeta = {
        available: detected.available,
        totalCount: detected.totalCount,
        pendingCount: detected.pendingCount,
        importedCount: detected.importedCount,
      };
      return { available: detected.available, items: detected.items };
    });
  }

  async importLegacy(paseo: Paseo): Promise<{
    ok: boolean;
    importedCount: number;
    skippedCount: number;
    bots: BotClientSummary[];
    error?: string;
  }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const { created, skippedCount } = await buildImportedBotRecords({
        existingBots: this.records,
        paseo,
        paseoHome: this.paseoHome,
        nowMs: this.now(),
      });
      if (created.length > 0) {
        this.records.push(...created);
        await this.saveLocked();
      }
      await this.refreshLegacyMetaLocked();
      this.emitSnapshot();
      return {
        ok: true,
        importedCount: created.length,
        skippedCount,
        bots: created.map((bot) => summarizeBotRecord(bot, this.effectiveWorkspaceDirFor(bot))),
      };
    });
  }

  async undoLegacyImport(paseo: Paseo): Promise<{
    ok: boolean;
    removedCount: number;
    error?: string;
  }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const imported = this.records.filter(
        (bot) => bot.importedFrom?.source === "personal-assistants",
      );
      if (imported.length === 0) {
        return { ok: true, removedCount: 0 };
      }
      await restoreMetadataOnUndoImport(imported, paseo);
      const removedIds = new Set(imported.map((bot) => bot.id));
      this.records = this.records.filter((bot) => !removedIds.has(bot.id));
      await this.saveLocked();
      await this.refreshLegacyMetaLocked();
      this.emitSnapshot();
      return { ok: true, removedCount: imported.length };
    });
  }

  onTurnBefore(agentId: string): void {
    const botId = this.botIdByAgentId.get(agentId);
    if (!botId) return;
    const nowMs = this.now();
    this.lastTurnStartedAtByAgent.set(agentId, nowMs);
    void this.mutations
      .run(async () => {
        await this.loadLocked();
        const bot = this.records.find((entry) => entry.id === botId);
        if (!bot || !bot.unreadByAgent[agentId]) return;
        delete bot.unreadByAgent[agentId];
        await this.saveLocked();
        this.emitSnapshot();
      })
      .catch(() => {});
  }

  async onTurnAfter(params: {
    readonly agentId: string;
    readonly turnId?: string | null;
    readonly outcomeKind: string;
    readonly isRateLimitFailure?: boolean;
    readonly paseo: Paseo;
  }): Promise<void> {
    const botId = this.botIdByAgentId.get(params.agentId);
    if (!botId) return;
    if (params.outcomeKind === "canceled") return;
    if (params.outcomeKind === "failed" && params.isRateLimitFailure) return;

    const completedAtMs = this.now();
    let failed = params.outcomeKind === "failed";

    if (!failed) {
      // Inspect closing assistant reply for this turn and suppress NO_REPLY or empty turns.
      const page = await params.paseo.agents
        .ref(params.agentId)
        .timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true })
        .catch(() => null);
      if (!page || page.error) return;
      const entries = page.entries ?? [];
      const turnEntries = params.turnId
        ? entries.filter((entry) => !entry.turnId || entry.turnId === params.turnId)
        : entries;
      let latestReplyText = "";
      for (let i = turnEntries.length - 1; i >= 0; i -= 1) {
        const item = turnEntries[i]?.item;
        if (item?.type === "assistant_message" && item.text.trim()) {
          latestReplyText = item.text;
          break;
        }
      }
      if (!latestReplyText.trim() || isNoReplyText(latestReplyText)) {
        return;
      }
    }

    await this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId && entry.archivedAtMs === null);
      if (!bot) return;
      if (
        bot.mainAgentId !== params.agentId &&
        !bot.sideTopicAgentIds.includes(params.agentId)
      ) {
        return;
      }
      const lastStarted = this.lastTurnStartedAtByAgent.get(params.agentId) ?? 0;
      const lastViewed = bot.viewedAtByAgent[params.agentId] ?? 0;
      if (lastStarted > completedAtMs || lastViewed >= completedAtMs) return;

      bot.unreadByAgent[params.agentId] = {
        agentId: params.agentId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        failed,
        updatedAtMs: completedAtMs,
      };
      await this.saveLocked();
      this.emitSnapshot();
    });
  }

  async onAgentCreated(
    agent: {
      readonly id: string;
      readonly workspaceId?: string | null;
      readonly parentAgentId?: string | null;
      readonly background?: boolean;
      readonly archivedAt?: string | null;
      readonly metadata?: Readonly<Record<string, unknown>> | null;
    },
    paseo: Paseo,
  ): Promise<void> {
    if (!agent.workspaceId || agent.background || agent.parentAgentId || agent.archivedAt) return;
    if (!this.protectedWorkspaceIds.has(agent.workspaceId)) return;
    if (agent.metadata?.[ASK_INBOX_BOT_THREAD_META_KEY] === "main") return;

    await this.bootReady;
    await this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find(
        (entry) => entry.archivedAtMs === null && entry.workspaceId === agent.workspaceId,
      );
      if (!bot) return;
      if (
        bot.mainAgentId === agent.id ||
        bot.sideTopicAgentIds.includes(agent.id) ||
        bot.pendingRotation?.newAgentId === agent.id
      ) {
        return;
      }
      bot.sideTopicAgentIds = dedupePushFront(bot.sideTopicAgentIds, agent.id, 64);
      bot.updatedAtMs = this.now();
      await this.saveLocked();
      await paseo.agents
        .ref(agent.id)
        .setMetadata(this.topicMetadataFor(bot))
        .catch(() => {});
      this.emitSnapshot();
    });
  }

  async onAgentArchived(agentId: string): Promise<void> {
    const botId = this.botIdByAgentId.get(agentId);
    if (!botId) return;
    await this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId);
      if (!bot) return;
      let changed = false;
      // Conditional match prevents a late archive event from clobbering a newly rotated mainAgentId.
      if (bot.mainAgentId === agentId) {
        bot.mainAgentId = null;
        bot.historyAgentIds = dedupePushFront(bot.historyAgentIds, agentId, MAX_BOT_HISTORY_IDS);
        changed = true;
      }
      if (bot.sideTopicAgentIds.includes(agentId)) {
        bot.sideTopicAgentIds = bot.sideTopicAgentIds.filter((id) => id !== agentId);
        bot.historyAgentIds = dedupePushFront(bot.historyAgentIds, agentId, MAX_BOT_HISTORY_IDS);
        changed = true;
      }
      if (bot.unreadByAgent[agentId]) {
        delete bot.unreadByAgent[agentId];
        changed = true;
      }
      if (changed) {
        bot.updatedAtMs = this.now();
        await this.saveLocked();
        this.emitSnapshot();
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.listeners.clear();
    await this.mutations.run(async () => {});
  }
}
