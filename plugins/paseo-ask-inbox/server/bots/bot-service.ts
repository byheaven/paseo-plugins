import { writeHealth } from "../health-file";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentSessionConfig, JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginHandlerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY,
  ASK_INBOX_BOT_DRAFT_META_KEY,
  ASK_INBOX_BOT_ID_META_KEY,
  ASK_INBOX_BOT_RULE_INJECT_META_KEY,
  ASK_INBOX_BOT_THREAD_META_KEY,
  DEFAULT_BOT_COLOR,
  DEFAULT_BOT_PORTRAIT,
  MAX_BOT_HISTORY_IDS,
  MAX_BOT_SIDE_TOPIC_IDS,
  botIdentityValue,
  botRecordSchema,
  botsStoreDocumentSchema,
  summarizeBotRecord,
  type BotAgentConfig,
  type BotClientSummary,
  type BotRecord,
  type BotRuleFilePreview,
  type HostBotsSnapshot,
} from "../../shared/bots";
import { identifyBot, PARENT_AGENT_ID_LABEL_KEY, type BotSession } from "../../shared/bot-identity";
import { hasGuardLabel } from "../../shared/label-guards";
import { isNoReplyText } from "../../shared/report-blocks";
import { resolveScheduleOutcome } from "../../shared/schedule-outcome";
import type { AskInboxConfig } from "../../shared/settings";
import { SCHEDULE_ID_LABEL_KEY } from "../../shared/types";
import {
  applyImportMetadataStamps,
  detectLegacyAssistants,
  prepareImportedBotRecords,
  restoreMetadataOnUndoImport,
} from "./legacy-import";
import {
  BOT_RULE_FILES_MARKER,
  DEFAULT_RULE_INJECT_BUDGET_MS,
  type RuleIssue,
  buildBotDynamicRulePrompt,
  isClaudeProviderId,
  parseStampedClaudeAgent,
} from "./rule-file-injector";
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

/** Work done for someone else: a child agent's or a schedule's session. */
function isDelegatedSession(labels: BotSession["labels"]): boolean {
  return [PARENT_AGENT_ID_LABEL_KEY, SCHEDULE_ID_LABEL_KEY, "paseo.schedule-run"].some((key) =>
    hasGuardLabel(labels, key),
  );
}

/** Legacy metadata marker retained so pre-existing sibling sessions are never adopted as Bot side topics. */
export const ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY = "ask-inbox.followUpSibling";

function draftMarkerBotId(metadata: BotSession["metadata"]): string {
  const marker = metadata?.[ASK_INBOX_BOT_DRAFT_META_KEY];
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return "";
  const raw = (marker as Record<string, unknown>).botId;
  return typeof raw === "string" ? raw.trim() : "";
}

/** Whether a session in a Bot workspace may become that Bot's side topic. */
function isAdoptableTopic(session: BotSession, targetBotId: string): boolean {
  if (isDelegatedSession(session.labels)) return false;
  if (session.metadata?.[ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY] === true) return false;
  const draftBotId = draftMarkerBotId(session.metadata);
  if (draftBotId && draftBotId !== targetBotId) return false;
  const rawBotId = session.metadata?.[ASK_INBOX_BOT_ID_META_KEY];
  const metaBotId = typeof rawBotId === "string" ? rawBotId.trim() : "";
  if (metaBotId && metaBotId !== targetBotId) return false;
  // `claimDraftMarker` has already given a Bot's own draft its topic identity. Any other identity
  // (helper, routine, delegated, or another resident) stays what it is.
  const bot = identifyBot(session);
  if (bot === null) return true;
  return (
    session.metadata?.[ASK_INBOX_BOT_THREAD_META_KEY] === "topic" &&
    metaBotId === targetBotId &&
    bot.role === "resident" &&
    bot.botId === botIdentityValue(targetBotId)
  );
}

export interface BotServiceOptions {
  readonly dataDir: string;
  readonly paseoHome?: string;
  readonly homeDir?: string;
  readonly hookBudgetMs?: number;
  readonly getHostIdentity: () => { readonly serverId: string; readonly hostLabel: string };
  readonly getConfig: () => AskInboxConfig;
  readonly onHealthAlert?: (event: {
    readonly kind: "corrupt_bots" | "boot_timeout";
    readonly attemptId: string;
  }) => void;
  readonly now?: () => number;
}

export class BotService {
  private readonly dataDir: string;
  private readonly filePath: string;
  private readonly paseoHome?: string;
  private readonly homeDir: string;
  private readonly hookBudgetMs: number;
  private readonly getHostIdentity: BotServiceOptions["getHostIdentity"];
  private readonly getConfig: BotServiceOptions["getConfig"];
  private readonly onHealthAlert?: BotServiceOptions["onHealthAlert"];
  private readonly now: () => number;
  private readonly instanceId = randomUUID();
  private readonly mutations = new SerialQueue();
  private readonly healthWrites = new SerialQueue();
  private readonly ruleFailures = new Map<string, Array<{ issue: RuleIssue; index?: number }>>();

  private async writeBootstrapHealth(timeout = false): Promise<void> {
    const rules = Array.from(this.ruleFailures, ([botId, files]) => ({ botId, files: [...files] }));
    const issues = new Set<string>();
    if (this.loadError) issues.add("corrupt_bots");
    if (timeout) issues.add("timeout");
    for (const { files } of rules) for (const { issue } of files) issues.add(issue);
    const health = { issues: [...issues], rules, timestamp: new Date(this.now()).toISOString() };
    await this.healthWrites.run(() => writeHealth(this.dataDir, "bot-bootstrap-health.json", health))
      .catch(() => console.warn("Could not write bot-bootstrap-health.json. Check plugin data directory permissions."));
    if (this.loadError) {
      this.onHealthAlert?.({ kind: "corrupt_bots", attemptId: "bots.json" });
    } else if (timeout) {
      this.onHealthAlert?.({ kind: "boot_timeout", attemptId: `${this.instanceId}:${this.now()}` });
    }
  }

  private loaded = false;
  private loadError: string | null = null;
  private disposed = false;
  private revision = 0;
  private records: BotRecord[] = [];

  // Synchronous in-memory indices read by lifecycle hooks.
  private readonly recordById = new Map<string, BotRecord>();
  private readonly botIdByAgentId = new Map<string, string>();
  private readonly pendingAgentBindings = new Map<string, string>();
  private readonly protectedWorkspaceIds = new Set<string>();
  /** An imported main session keeps running in the workspace it came with, not in `workspaceId`. */
  private readonly mainWorkspaceIdByAgent = new Map<string, string>();
  private readonly invalidatedClaudeAgentIds = new Set<string>();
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
    this.homeDir = options.homeDir ?? homedir();
    this.hookBudgetMs = options.hookBudgetMs ?? DEFAULT_RULE_INJECT_BUDGET_MS;
    this.getHostIdentity = options.getHostIdentity;
    this.getConfig = options.getConfig;
    this.onHealthAlert = options.onHealthAlert;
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
      const expanded = expandUserPath(custom, this.homeDir);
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
      if (bot.workspaceId) {
        this.protectedWorkspaceIds.add(bot.workspaceId);
      }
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
    await this.readBots();
    this.loaded = true;
    await this.writeBootstrapHealth();
  }

  private async readBots(): Promise<void> {
    this.loadError = null;
    let rawText: string;
    try {
      rawText = await readFile(this.filePath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        this.records = [];
        this.rebuildMemoryIndices();
        return;
      }
      this.loadError = error instanceof Error ? error.message : String(error ?? "read failed");
      this.records = [];
      this.rebuildMemoryIndices();
      return;
    }

    try {
      const raw = JSON.parse(rawText) as unknown;
      const parsedDoc = botsStoreDocumentSchema.safeParse(raw);
      if (parsedDoc.success) {
        this.records = parsedDoc.data.bots;
      } else if (
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        Array.isArray((raw as { bots?: unknown }).bots)
      ) {
        // Attempt lossless repair for oversized sideTopicAgentIds before failing closed.
        const rawBots = (raw as { bots: unknown[] }).bots;
        const recovered: BotRecord[] = [];
        let invalidCount = 0;
        for (const item of rawBots) {
          let candidate = item;
          if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
            const obj = candidate as Record<string, unknown>;
            if (Array.isArray(obj.sideTopicAgentIds) && obj.sideTopicAgentIds.length > MAX_BOT_SIDE_TOPIC_IDS) {
              const kept = obj.sideTopicAgentIds.slice(0, MAX_BOT_SIDE_TOPIC_IDS);
              const overflow = obj.sideTopicAgentIds.slice(MAX_BOT_SIDE_TOPIC_IDS);
              const prevHistory = Array.isArray(obj.historyAgentIds) ? obj.historyAgentIds : [];
              candidate = {
                ...obj,
                sideTopicAgentIds: kept,
                historyAgentIds: [...overflow, ...prevHistory].slice(0, MAX_BOT_HISTORY_IDS),
              };
            }
          }
          const parsedItem = botRecordSchema.safeParse(candidate);
          if (parsedItem.success) recovered.push(parsedItem.data);
          else invalidCount += 1;
        }
        this.records = recovered;
        if (invalidCount > 0) {
          this.loadError = `bots.json contains ${invalidCount} invalid record(s); refusing destructive overwrite`;
        }
      } else {
        this.records = [];
        this.loadError = "bots.json has unexpected top-level format; refusing destructive overwrite";
      }
    } catch (error) {
      this.records = [];
      this.loadError = `bots.json parse failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.rebuildMemoryIndices();
  }

  private async saveLocked(): Promise<void> {
    if (this.loadError) {
      throw new Error(`Bot 存储加载异常，已阻止覆盖原文件：${this.loadError}`);
    }
    // Callers keep editing the record they hold after a save, so the parsed copy is only written.
    const validated = botsStoreDocumentSchema.parse({ version: 1, bots: this.records });
    this.rebuildMemoryIndices();
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomBytes(4).toString("hex")}.tmp`;
    const payload = JSON.stringify(validated, null, 2);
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

  whenReady(): Promise<void> {
    return this.bootReady;
  }

  /** Returns the active (unarchived) Bot owning this agent via member index, never by workspace alone. */
  findActiveBotIdForAgent(agentId: string): string | null {
    if (!agentId) return null;
    const botId = this.botIdByAgentId.get(agentId);
    if (!botId) return null;
    const bot = this.recordById.get(botId);
    return bot && bot.archivedAtMs === null ? bot.id : null;
  }

  private async awaitBootReadyBounded(): Promise<boolean> {
    if (this.loaded) return true;
    const budgetMs = Math.max(50, Math.min(this.hookBudgetMs, 2_000));
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const ready = await Promise.race([
        this.bootReady.then(() => true),
        new Promise<boolean>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(false), budgetMs);
        }),
      ]);
      if (!ready) void this.writeBootstrapHealth(true);
      return ready;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async resolveComparableDir(rawPath: string | null | undefined): Promise<string> {
    const normalized = normalizeDirPath(rawPath);
    if (!normalized) return "";
    try {
      return normalizeDirPath(await realpath(normalized));
    } catch {
      return normalized;
    }
  }

  private activeBotForWorkspace(workspaceId: string | null | undefined): BotRecord | undefined {
    if (!workspaceId) return undefined;
    const active = this.records.filter((bot) => bot.archivedAtMs === null);
    return (
      active.find((bot) => bot.workspaceId === workspaceId) ??
      active.find((bot) => bot.mainAgentId !== null && this.mainWorkspaceIdByAgent.get(bot.mainAgentId) === workspaceId)
    );
  }

  /** Finds where each main session runs, and gives every Bot a workspace for its topics. */
  async bindWorkspaces(paseo: Paseo): Promise<void> {
    await this.bootReady;
    await this.mutations.run(async () => {
      await this.loadLocked();
      let changed = false;
      for (const bot of this.records) {
        if (bot.archivedAtMs !== null || !bot.mainAgentId) continue;
        const live = (await paseo.agents.ref(bot.mainAgentId).refresh().catch(() => null))?.agent;
        if (!live || live.archivedAt) continue;
        if (live.workspaceId) this.mainWorkspaceIdByAgent.set(bot.mainAgentId, live.workspaceId);
        if (bot.workspaceId) continue;
        await this.ensureBotWorkspaceLocked(bot, paseo).catch(() => {});
        changed ||= bot.workspaceId !== null;
      }
      if (!changed) return;
      await this.saveLocked();
      this.emitSnapshot();
    });
  }

  /** Turns the marker a Bot's draft tab carries into the identity a topic created here gets. */
  private claimDraftMarker<
    T extends {
      readonly metadata?: Record<string, JsonValue>;
      readonly workspaceId?: string | null;
    },
  >(request: T): T {
    if (request.metadata?.[ASK_INBOX_BOT_DRAFT_META_KEY] === undefined) return request;
    const markerBotId = draftMarkerBotId(request.metadata);
    const { [ASK_INBOX_BOT_DRAFT_META_KEY]: _marker, ...metadata } = request.metadata;
    const bot = this.activeBotForWorkspace(request.workspaceId);
    if (!bot) {
      return { ...request, metadata };
    }
    const markerMatchesBot = !markerBotId || markerBotId === bot.id;
    const restAdoptable = isAdoptableTopic({ metadata }, bot.id);
    if (markerMatchesBot && restAdoptable) {
      return {
        ...request,
        metadata: { ...metadata, ...this.topicMetadataFor(bot) },
      };
    }
    // Foreign or conflicting marker: never overwrite an established identity, and retain a foreign
    // draft marker when no other foreign identity is present so open/create hooks cannot adopt it.
    return {
      ...request,
      metadata: restAdoptable ? request.metadata : metadata,
    };
  }

  /**
   * Stamp per-session dynamic rule eligibility and configured Claude `--agent` override
   * strictly for explicit Bot creations (never workspace-inferred, so child subagents and
   * scheduled runs inside a Bot workspace are never stamped).
   */
  async attachToAgentCreate<
    T extends {
      readonly config: AgentSessionConfig;
      readonly metadata?: Record<string, JsonValue>;
      readonly workspaceId?: string | null;
    },
  >(input: T): Promise<T> {
    if (input.config.internal) return input;
    const markers = [ASK_INBOX_BOT_ID_META_KEY, ASK_INBOX_BOT_DRAFT_META_KEY];
    if (!markers.some((key) => input.metadata?.[key] !== undefined)) return input;
    if (!(await this.awaitBootReadyBounded())) return input;

    const request = this.claimDraftMarker(input);
    const metaBotId = request.metadata?.[ASK_INBOX_BOT_ID_META_KEY];
    const resolvedBotId = typeof metaBotId === "string" && metaBotId.trim() ? metaBotId.trim() : null;
    if (!resolvedBotId) return request;

    const bot = this.recordById.get(resolvedBotId);
    if (!bot || bot.archivedAtMs !== null) return request;

    let nextMetadata: Record<string, JsonValue> | undefined = request.metadata;
    let nextConfig = request.config;
    let changed = false;

    if (request.metadata?.[ASK_INBOX_BOT_RULE_INJECT_META_KEY] === undefined) {
      nextMetadata = {
        ...nextMetadata,
        [ASK_INBOX_BOT_RULE_INJECT_META_KEY]: bot.injectRuleFiles,
      };
      changed = true;
    }

    if (bot.claudeAgent && isClaudeProviderId(request.config.provider)) {
      const existingProviderOptions =
        request.config.providerOptions &&
        typeof request.config.providerOptions === "object" &&
        !Array.isArray(request.config.providerOptions)
          ? (request.config.providerOptions as Record<string, unknown>)
          : {};
      const existingExtraArgs =
        existingProviderOptions.extraArgs &&
        typeof existingProviderOptions.extraArgs === "object" &&
        !Array.isArray(existingProviderOptions.extraArgs)
          ? (existingProviderOptions.extraArgs as Record<string, string | null>)
          : {};
      if (!(typeof existingExtraArgs.agent === "string" && existingExtraArgs.agent.trim())) {
        nextConfig = {
          ...request.config,
          providerOptions: {
            ...existingProviderOptions,
            extraArgs: {
              ...existingExtraArgs,
              agent: bot.claudeAgent,
            },
          },
        };
        nextMetadata = {
          ...nextMetadata,
          [ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY]: {
            agent: bot.claudeAgent,
            provider: request.config.provider,
          },
        };
        changed = true;
      }
    }

    if (!changed) return request;
    return {
      ...request,
      config: nextConfig,
      metadata: nextMetadata,
    };
  }

  /**
   * The Bot about to adopt this new session, by the rules of `onAgentCreated`. That hook runs once
   * the provider has started, which is too late for the first launch to carry the instructions.
   */
  private adoptingBotId(request: PluginSessionOpenRequest): string | undefined {
    const bot = this.activeBotForWorkspace(request.workspaceId);
    if (request.reason !== "create" || !bot || !isAdoptableTopic(request, bot.id)) return undefined;
    return bot.id;
  }

  /** Attach Bot instructions and optional dynamically loaded rule files at `agent.open.before`. */
  async attachToAgentOpen<T extends PluginSessionOpenRequest>(
    request: T,
    paseo?: Paseo | null,
  ): Promise<T> {
    if (request.purpose !== "interactive" || request.background) return request;
    if (!(await this.awaitBootReadyBounded())) return request;

    const rawMetaBotId = request.metadata?.[ASK_INBOX_BOT_ID_META_KEY];
    const trimmedMetaBotId = typeof rawMetaBotId === "string" ? rawMetaBotId.trim() : "";
    const existingIdentity = trimmedMetaBotId ? identifyBot(request) : null;
    const validMetaBotId =
      trimmedMetaBotId &&
      (!existingIdentity ||
        (existingIdentity.role === "resident" &&
          (existingIdentity.source !== "custom" ||
            existingIdentity.botId === botIdentityValue(trimmedMetaBotId))))
        ? trimmedMetaBotId
        : "";
    const resolvedBotId =
      validMetaBotId ||
      this.pendingAgentBindings.get(request.agentId) ||
      this.botIdByAgentId.get(request.agentId) ||
      this.adoptingBotId(request);
    if (!resolvedBotId) return request;

    const bot = this.recordById.get(resolvedBotId);
    if (!bot || bot.archivedAtMs !== null) return request;
    if (bot.mainAgentId === request.agentId && request.workspaceId) {
      this.mainWorkspaceIdByAgent.set(request.agentId, request.workspaceId);
    }

    const capabilities = (request as { capabilities?: { appendSystemPrompt?: boolean } }).capabilities;
    if (capabilities && capabilities.appendSystemPrompt === false) return request;

    const existing = request.appendSystemPrompt ?? [];
    const additions: string[] = [];

    const instructions = bot.instructions.trim();
    if (
      instructions &&
      !existing.some((entry) => entry.trim() === instructions || entry.includes(instructions))
    ) {
      additions.push(instructions);
    }

    // Track provider switches that invalidate a create-time Claude `--agent` flag.
    const rawClaudeStamp = request.metadata?.[ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY];
    const parsedClaudeStamp = parseStampedClaudeAgent(rawClaudeStamp);
    const stampInvalidatedByProviderChange = Boolean(
      parsedClaudeStamp && parsedClaudeStamp.provider !== request.provider,
    );
    if (stampInvalidatedByProviderChange) {
      this.invalidatedClaudeAgentIds.add(request.agentId);
      // Do not await writes to the opening agent inside `agent.open.before`.
      if (paseo) {
        void paseo.agents
          .ref(request.agentId)
          .setMetadata({ [ASK_INBOX_BOT_CLAUDE_AGENT_META_KEY]: null })
          .catch(() => {});
      }
    }
    const claudeAgentActive = Boolean(
      parsedClaudeStamp &&
        !stampInvalidatedByProviderChange &&
        !this.invalidatedClaudeAgentIds.has(request.agentId) &&
        bot.claudeAgent &&
        parsedClaudeStamp.agent === bot.claudeAgent &&
        parsedClaudeStamp.provider === request.provider &&
        isClaudeProviderId(request.provider),
    );

    const rawRuleInject = request.metadata?.[ASK_INBOX_BOT_RULE_INJECT_META_KEY];
    const sessionEligibleForRuleInject =
      rawRuleInject === true
        ? true
        : rawRuleInject === false
          ? false
          : request.reason === "create";

    if (
      bot.injectRuleFiles &&
      sessionEligibleForRuleInject &&
      bot.ruleFiles.length > 0 &&
      !existing.some((entry) => entry.includes(BOT_RULE_FILES_MARKER))
    ) {
      const failures: Array<{ issue: RuleIssue; index?: number }> = [];
      const rulePrompt = await buildBotDynamicRulePrompt({
        onIssue: (issue, index) => failures.push({ issue, index }),
        ruleFiles: bot.ruleFiles,
        provider: request.provider,
        cwd: request.cwd,
        effectiveWorkspaceDir: this.effectiveWorkspaceDirFor(bot),
        claudeAgent: bot.claudeAgent,
        claudeAgentActive,
        homeDir: this.homeDir,
        budgetMs: this.hookBudgetMs,
      });
      if (failures.length) this.ruleFailures.set(bot.id, [...failures]);
      else this.ruleFailures.delete(bot.id);
      await this.writeBootstrapHealth();
      if (rulePrompt) {
        additions.push(rulePrompt);
      }
    }

    if (additions.length === 0) return request;

    return {
      ...request,
      appendSystemPrompt: [...existing, ...additions],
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
          let liveNew: Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["refresh"]>>;
          try {
            liveNew = await paseo.agents.ref(pending.newAgentId).refresh();
          } catch {
            // Preserve pendingRotation when creation state cannot be confirmed yet.
            continue;
          }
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
          let archiveComplete = true;
          if (oldId && oldId !== bot.mainAgentId) {
            let liveOld: Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["refresh"]>> | undefined;
            try {
              liveOld = await paseo.agents.ref(oldId).refresh();
            } catch {
              // Keep pendingRotation when daemon state cannot be verified yet.
              archiveComplete = false;
            }
            if (archiveComplete && liveOld?.agent?.id === oldId && !liveOld.agent.archivedAt) {
              try {
                await paseo.agents.ref(oldId).setMetadata({ "bot-identity.primary": null });
                await paseo.agents.ref(oldId).archive();
              } catch {
                archiveComplete = false;
              }
            }
            if (archiveComplete) {
              bot.historyAgentIds = dedupePushFront(bot.historyAgentIds, oldId, MAX_BOT_HISTORY_IDS);
              delete bot.unreadByAgent[oldId];
            }
          }
          if (archiveComplete) {
            bot.pendingRotation = null;
            bot.updatedAtMs = this.now();
            changed = true;
          }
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
    let effectiveConfig: BotAgentConfig | null = agentConfig;
    if (agentConfig?.profileId && !agentConfig.provider?.trim()) {
      const configApi = (
        paseo as unknown as {
          config?: {
            get?: () => Promise<{
              config?: {
                agentProfiles?: ReadonlyArray<{
                  id: string;
                  provider?: string;
                  model?: string;
                  modeId?: string;
                  thinkingOptionId?: string;
                  featureValues?: Record<string, unknown>;
                  options?: Record<string, unknown>;
                }>;
              };
            }>;
          };
        }
      ).config;
      const loaded = await configApi?.get?.().catch(() => null);
      const profile = loaded?.config?.agentProfiles?.find((entry) => entry.id === agentConfig.profileId);
      if (!profile || !profile.provider?.trim()) {
        throw new Error(`主机配置档 "${agentConfig.profileId}" 不可用或未找到`);
      }
      const mergedOptions: Record<string, string | boolean> = {};
      for (const source of [profile.featureValues, profile.options, agentConfig.options]) {
        if (!source) continue;
        for (const [k, v] of Object.entries(source)) {
          if (typeof v === "string" || typeof v === "boolean") mergedOptions[k] = v;
        }
      }
      effectiveConfig = {
        provider: profile.provider,
        ...(profile.model ? { model: profile.model } : {}),
        ...(agentConfig.modeId ?? profile.modeId ? { modeId: agentConfig.modeId ?? profile.modeId } : {}),
        ...(agentConfig.thinkingOptionId ?? profile.thinkingOptionId
          ? { thinkingOptionId: agentConfig.thinkingOptionId ?? profile.thinkingOptionId }
          : {}),
        ...(Object.keys(mergedOptions).length > 0 ? { options: mergedOptions } : {}),
      };
    }

    const rawProvider = effectiveConfig?.provider?.trim() ?? "";
    const rawModel = effectiveConfig?.model?.trim() ?? "";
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
      ...(effectiveConfig?.modeId ? { modeId: effectiveConfig.modeId } : {}),
      ...(effectiveConfig?.thinkingOptionId ? { thinkingOptionId: effectiveConfig.thinkingOptionId } : {}),
      ...(effectiveConfig?.options ? { options: effectiveConfig.options } : {}),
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
      [ASK_INBOX_BOT_RULE_INJECT_META_KEY]: bot.injectRuleFiles,
    };
  }

  private topicMetadataFor(bot: BotRecord): Record<string, JsonValue> {
    return {
      "bot-identity.id": botIdentityValue(bot.id),
      "bot-identity.role": "resident",
      [ASK_INBOX_BOT_ID_META_KEY]: bot.id,
      [ASK_INBOX_BOT_THREAD_META_KEY]: "topic",
      [ASK_INBOX_BOT_RULE_INJECT_META_KEY]: bot.injectRuleFiles,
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
      injectRuleFiles?: boolean;
      claudeAgent?: string | null;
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
        injectRuleFiles: input.injectRuleFiles === true,
        claudeAgent: input.claudeAgent?.trim() || null,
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
      injectRuleFiles?: boolean;
      claudeAgent?: string | null;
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
      if (input.injectRuleFiles !== undefined) bot.injectRuleFiles = input.injectRuleFiles;
      if (input.claudeAgent !== undefined) bot.claudeAgent = input.claudeAgent?.trim() || null;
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
        let refreshed: Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["refresh"]>>;
        try {
          refreshed = await paseo.agents.ref(bot.mainAgentId).refresh();
        } catch (error) {
          // Never auto-rotate on transient read/transport errors; preserve existing mainAgentId.
          return {
            ok: false,
            error: `读取主会话状态失败，已保留原绑定：${error instanceof Error ? error.message : String(error ?? "refresh failed")}`,
          };
        }
        const live = refreshed?.agent;
        if (live && live.id === bot.mainAgentId && !live.archivedAt) {
          const resumable =
            live.status !== "closed" || Boolean(live.persistence?.sessionId?.trim());
          if (resumable) {
            const targetDir = await this.resolveComparableDir(this.effectiveWorkspaceDirFor(bot));
            const liveDir = await this.resolveComparableDir(live.cwd);
            if (live.workspaceId && !bot.workspaceId && (!liveDir || liveDir === targetDir)) {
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

      let archiveError: string | null = null;
      if (oldAgentId && oldAgentId !== createdId) {
        let oldArchived = false;
        try {
          await paseo.agents.ref(oldAgentId).setMetadata({ "bot-identity.primary": null });
          await paseo.agents.ref(oldAgentId).archive();
          oldArchived = true;
        } catch (error) {
          // Verify whether the old agent is already gone/archived before keeping recovery state.
          const checked = await paseo.agents.ref(oldAgentId).refresh().catch(() => undefined);
          if (checked === null || checked?.agent?.archivedAt) {
            oldArchived = true;
          } else {
            archiveError =
              error instanceof Error ? error.message : String(error ?? "旧主会话归档失败");
          }
        }
        if (oldArchived) {
          bot.historyAgentIds = dedupePushFront(bot.historyAgentIds, oldAgentId, MAX_BOT_HISTORY_IDS);
          delete bot.unreadByAgent[oldAgentId];
          bot.pendingRotation = null;
        }
      } else {
        bot.pendingRotation = null;
      }

      bot.updatedAtMs = this.now();
      await this.saveLocked();
      this.emitSnapshot();

      return {
        ok: true,
        agentId: createdId,
        previousAgentId: oldAgentId,
        workspaceId,
        ...(archiveError ? { error: `新主会话已创建，但旧会话归档待重试：${archiveError}` } : {}),
      };
    });
  }

  async createSideTopic(
    botId: string,
    title: string | undefined,
    paseo: Paseo,
    options?: {
      readonly agentId?: string;
      readonly idempotencyKey?: string;
      readonly initialPrompt?: string;
      readonly clientMessageId?: string;
    },
  ): Promise<{
    ok: boolean;
    agentId?: string;
    workspaceId?: string | null;
    deduplicated?: boolean;
    error?: string;
  }> {
    await this.bootReady;
    return this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.records.find((entry) => entry.id === botId && entry.archivedAtMs === null);
      if (!bot) return { ok: false, error: `未找到可用 Bot（${botId}）` };

      const requestedId = options?.agentId?.trim() || "";
      if (requestedId) {
        const existing = await paseo.agents.ref(requestedId).refresh().catch(() => null);
        if (existing?.agent?.id === requestedId && !existing.agent.archivedAt) {
          if (bot.mainAgentId !== requestedId && !bot.sideTopicAgentIds.includes(requestedId)) {
            bot.sideTopicAgentIds = dedupePushFront(
              bot.sideTopicAgentIds,
              requestedId,
              MAX_BOT_SIDE_TOPIC_IDS,
            );
            bot.updatedAtMs = this.now();
            await this.saveLocked();
            this.emitSnapshot();
          }
          return {
            ok: true,
            agentId: requestedId,
            workspaceId: existing.agent.workspaceId ?? bot.workspaceId,
            deduplicated: true,
          };
        }
      }

      const workspaceId = await this.ensureBotWorkspaceLocked(bot, paseo);
      const config = await this.resolveProviderModelSelection(bot.agentConfig, paseo);
      const newAgentId = requestedId || randomUUID();
      const idempotencyKey = options?.idempotencyKey?.trim() || `ask-inbox:bot-topic:${bot.id}:${newAgentId}`;
      const initialPrompt = options?.initialPrompt?.trim() || "";
      const clientMessageId = options?.clientMessageId?.trim() || "";
      const topicTitle = title?.trim() || `${bot.name} · 旁路话题`;
      this.pendingAgentBindings.set(newAgentId, bot.id);
      try {
        const handle = await paseo.workspaces.ref(workspaceId).agents.create({
          agentId: newAgentId,
          idempotencyKey,
          config,
          title: topicTitle,
          ...(initialPrompt ? { prompt: initialPrompt } : {}),
          ...(initialPrompt && clientMessageId ? { clientMessageId } : {}),
          background: false,
          metadata: this.topicMetadataFor(bot),
        });
        bot.sideTopicAgentIds = dedupePushFront(
          bot.sideTopicAgentIds,
          handle.id,
          MAX_BOT_SIDE_TOPIC_IDS,
        );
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
      const { created, pendingStamps, skippedCount } = await prepareImportedBotRecords({
        existingBots: this.records,
        paseo,
        paseoHome: this.paseoHome,
        nowMs: this.now(),
      });
      if (created.length > 0) {
        // Persist records & pre-import metadata snapshots BEFORE stamping adopted agents.
        const prevCount = this.records.length;
        this.records.push(...created);
        try {
          await this.saveLocked();
        } catch (error) {
          this.records.length = prevCount;
          this.rebuildMemoryIndices();
          return {
            ok: false,
            importedCount: 0,
            skippedCount,
            bots: [],
            error: error instanceof Error ? error.message : "保存导入记录失败",
          };
        }
      }
      const stampFailures = await applyImportMetadataStamps(pendingStamps, paseo);
      await this.refreshLegacyMetaLocked();
      this.emitSnapshot();
      return {
        ok: stampFailures.length === 0,
        importedCount: created.length,
        skippedCount,
        bots: created.map((bot) => summarizeBotRecord(bot, this.effectiveWorkspaceDirFor(bot))),
        ...(stampFailures.length > 0
          ? { error: `部分会话身份标记写入失败：${stampFailures.join("; ")}` }
          : {}),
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
      const { restoredBotIds, failedAgentsByBotId, errors } = await restoreMetadataOnUndoImport(
        imported,
        paseo,
      );
      // Remove only bots whose metadata restored cleanly; preserve failed ones for retry.
      this.records = this.records
        .filter((bot) => !restoredBotIds.has(bot.id))
        .map((bot) => {
          const remaining = failedAgentsByBotId.get(bot.id);
          if (!remaining || !bot.importedFrom) return bot;
          return {
            ...bot,
            importedFrom: {
              ...bot.importedFrom,
              previousMetadataByAgent: remaining,
            },
          };
        });
      await this.saveLocked();
      await this.refreshLegacyMetaLocked();
      this.emitSnapshot();
      return {
        ok: errors.length === 0,
        removedCount: restoredBotIds.size,
        ...(errors.length > 0 ? { error: `部分会话元数据恢复失败，已保留撤销记录以便重试：${errors.join("; ")}` } : {}),
      };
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
      if (
        !latestReplyText.trim() ||
        isNoReplyText(latestReplyText) ||
        resolveScheduleOutcome({
          agent: page.agent,
          replyText: latestReplyText,
          turnId: params.turnId,
        }).kind === "noop"
      ) {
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
      readonly labels?: Readonly<Record<string, string>> | null;
      readonly metadata?: Readonly<Record<string, unknown>> | null;
    },
    paseo: Paseo,
  ): Promise<void> {
    if (!agent.workspaceId || agent.background || agent.parentAgentId || agent.archivedAt) return;
    const workspaceBot = this.activeBotForWorkspace(agent.workspaceId);
    if (!workspaceBot) return;
    if (agent.metadata?.[ASK_INBOX_BOT_THREAD_META_KEY] === "main") return;

    let labels = agent.labels;
    let metadata = agent.metadata;
    let parentAgentId = agent.parentAgentId;
    let archivedAt = agent.archivedAt;
    if (labels === undefined) {
      const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
      const live = refreshed?.agent;
      // Fail closed when labels were omitted and cannot be verified from live host state.
      if (!live || live.background) return;
      labels = live.labels;
      metadata = { ...(metadata ?? {}), ...(live.metadata ?? {}) };
      parentAgentId =
        parentAgentId ??
        (typeof live.labels?.[PARENT_AGENT_ID_LABEL_KEY] === "string"
          ? live.labels[PARENT_AGENT_ID_LABEL_KEY]
          : null);
      archivedAt = archivedAt ?? live.archivedAt;
    }
    if (parentAgentId || archivedAt) return;
    if (metadata?.[ASK_INBOX_BOT_THREAD_META_KEY] === "main") return;
    if (!isAdoptableTopic({ metadata, labels, parentAgentId }, workspaceBot.id)) return;

    await this.bootReady;
    await this.mutations.run(async () => {
      await this.loadLocked();
      const bot = this.activeBotForWorkspace(agent.workspaceId);
      if (!bot || !isAdoptableTopic({ metadata, labels, parentAgentId }, bot.id)) return;
      if (
        bot.mainAgentId === agent.id ||
        bot.sideTopicAgentIds.includes(agent.id) ||
        bot.pendingRotation?.newAgentId === agent.id
      ) {
        return;
      }
      bot.sideTopicAgentIds = dedupePushFront(
        bot.sideTopicAgentIds,
        agent.id,
        MAX_BOT_SIDE_TOPIC_IDS,
      );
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
