import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  PARENT_AGENT_ID_LABEL_KEY,
  botDisplayName,
  isHiddenHelperAgent,
  isLiveBotChat,
  residentBot,
} from "../shared/bot-identity";
import {
  PARENT_SERVER_ID_LABEL_KEY,
  findMatchingProjectRule,
} from "../shared/project-classifier";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import {
  askCardSpinOffDispatchSchema,
  askCardSpinOffTopicSchema,
  formatSpinOffLabel,
  type AskCardSpinOffDispatch,
  type AskCardSpinOffTopic,
} from "../shared/spin-off";
import {
  BotHandoffPreSendError,
  deliverPromptToOwningBot,
  isBotHandoffPreSendError,
  resolveReportToChatId,
} from "./bot-handoff";

type Paseo = PluginHandlerContext["paseo"];
type RemoteClient = Awaited<ReturnType<Paseo["hosts"]["client"]>>;

const DISPATCH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DISPATCH_MAX_TERMINAL_ENTRIES = 120;
const MAX_ANSWER_SUMMARY_CHARS = 500;

const frozenTargetSchema = z.object({
  botServerId: z.string().max(128).nullable(),
  botAgentId: z.string().min(1).max(128),
  botName: z.string().max(120).optional(),
});

type FrozenTarget = z.output<typeof frozenTargetSchema>;

const spinOffEntrySchema = z.object({
  key: z.string().min(1).max(64),
  messageId: z.string().min(1).max(80),
  agentId: z.string().min(1).max(128),
  cardId: z.string().min(1).max(96),
  openedAt: z.string().min(1).max(64),
  spinOffTopic: askCardSpinOffTopicSchema,
  answerSummary: z.string().max(MAX_ANSWER_SUMMARY_CHARS).default(""),
  state: z.enum(["pending", "resolved", "sent", "failed"]),
  frozenTarget: frozenTargetSchema.optional(),
  result: askCardSpinOffDispatchSchema.optional(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
});

type SpinOffEntry = z.output<typeof spinOffEntrySchema>;

const spinOffFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(spinOffEntrySchema).default([]),
});

export interface SpinOffDispatcherOptions {
  readonly filePath?: string;
  readonly now?: () => number;
  readonly getConfig?: () => AskInboxConfig;
  readonly waitReady?: () => Promise<unknown>;
  readonly deliverToBot?: typeof deliverPromptToOwningBot;
  readonly onCorruptQuarantine?: () => void;
  readonly onDispatchUpdated?: (params: {
    readonly agentId: string;
    readonly cardId: string;
    readonly openedAt: string;
    readonly dispatch: AskCardSpinOffDispatch;
    readonly topic: AskCardSpinOffTopic;
    readonly agentTitle?: string;
  }) => Promise<void> | void;
}

function defaultFilePath(): string {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(home, "plugin-data", "paseo-ask-inbox", "spin-off-dispatches.json");
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function writeAtomicDurable(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  let fd: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fd = await open(tmpPath, "w", 0o600);
    await fd.writeFile(content, "utf8");
    await fd.datasync().catch(() => fd?.sync().catch(() => {}));
    await fd.close();
    fd = null;
    await rename(tmpPath, filePath);
  } catch (error) {
    if (fd) await fd.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export function buildSpinOffKey(agentId: string, cardId: string, openedAt: string): string {
  return createHash("sha256")
    .update(`${agentId}\0${cardId}\0${openedAt}`)
    .digest("hex")
    .slice(0, 32);
}

export function buildSpinOffMessageId(agentId: string, cardId: string, openedAt: string): string {
  return `ask-inbox:spinoff:${buildSpinOffKey(agentId, cardId, openedAt)}`;
}

export function formatSpinOffPrompt(params: {
  readonly topic: AskCardSpinOffTopic;
  readonly answerSummary?: string;
  readonly sourceAgentId: string;
  readonly sourceServerId: string | null;
  readonly sourceWorkspaceId?: string | null;
  readonly sourceTitle: string;
  readonly sourceCwd?: string | null;
  readonly fromSelfBot?: boolean;
}): string {
  const title = params.topic.title?.trim();
  const lines = [
    params.fromSelfBot
      ? "[延伸议题交办 · 来自本会话提问卡] Goal: open (Grill first)"
      : "[延伸议题交办 · 用户在提问卡中勾选交办] Goal: open (Grill first)",
    "",
    "用户在回答原会话的决策卡时，主动勾选了将下方延伸/上游议题交办给你统筹评估。请先核对原会话当前进展与同仓并发改动，再决定是否直接与用户探讨或另派独立任务（不要盲目与原会话撞车）。",
    "",
    ...(title && title !== params.topic.question.trim() ? [`- 议题概要：${title}`] : []),
    `- 延伸问题：${params.topic.question.trim()}`,
    "- 客观背景：",
    params.topic.context.trim(),
    ...(params.answerSummary?.trim()
      ? ["", `- 原提问卡用户刚确认的回复：${params.answerSummary.trim().slice(0, MAX_ANSWER_SUMMARY_CHARS)}`]
      : []),
    "",
    "来源会话（只读参考，如需完整细节可调用 `get_agent_activity` 读取）：",
    `- 会话标题：${params.sourceTitle}`,
    `- agentId：\`${params.sourceAgentId}\``,
    `- 主机：${params.sourceServerId ? `\`${params.sourceServerId}\`` : "本机"}`,
    ...(params.sourceWorkspaceId ? [`- workspaceId：\`${params.sourceWorkspaceId}\``] : []),
    ...(params.sourceCwd ? [`- cwd：\`${params.sourceCwd}\``] : []),
  ];
  return lines.join("\n");
}

function wrapAgentsForPreSendFreeze(
  agentsApi: Paseo["agents"],
  serverId: string | null,
  onBeforeSend: (target: { botServerId: string | null; botAgentId: string }) => Promise<void>,
): Paseo["agents"] {
  return {
    ...agentsApi,
    list: agentsApi.list.bind(agentsApi),
    ref: (id: string) => {
      const handle = agentsApi.ref(id);
      return {
        ...handle,
        refresh: handle.refresh.bind(handle),
        send: async (text: string, options?: Parameters<typeof handle.send>[1]) => {
          await onBeforeSend({ botServerId: serverId, botAgentId: id });
          return handle.send(text, options);
        },
      } as ReturnType<Paseo["agents"]["ref"]>;
    },
  };
}

function wrapPaseoForPreSendFreeze(
  paseo: Paseo,
  selfServerId: string | null,
  onBeforeSend: (target: { botServerId: string | null; botAgentId: string }) => Promise<void>,
): Paseo {
  return {
    ...paseo,
    agents: wrapAgentsForPreSendFreeze(paseo.agents, selfServerId, onBeforeSend),
    hosts: {
      ...paseo.hosts,
      list: paseo.hosts.list.bind(paseo.hosts),
      client: async (remoteServerId: string): Promise<RemoteClient> => {
        const remote = await paseo.hosts.client(remoteServerId);
        return {
          ...remote,
          dispose: remote.dispose.bind(remote),
          agents: wrapAgentsForPreSendFreeze(remote.agents, remoteServerId, onBeforeSend),
        };
      },
    },
  };
}

async function findOwnBotMainSession(
  paseo: Paseo,
  preferredBotId: string,
  excludeAgentId: string,
): Promise<
  | { readonly kind: "found"; readonly target: { readonly botAgentId: string; readonly botName: string } }
  | { readonly kind: "not_found" }
  | { readonly kind: "ambiguous" | "incomplete" }
> {
  const MAX_PAGES = 5;
  const matches: Array<{ readonly botAgentId: string; readonly botName: string }> = [];
  let sawWholeDirectory = false;
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    const page = await paseo.agents
      .list({
        includeBackground: true,
        sort: [{ key: "created_at", direction: "desc" }],
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      })
      .catch(() => null);
    if (!page) break;

    for (const entry of page.entries) {
      const { agent, project } = entry;
      if (agent.id === excludeAgentId) continue;
      if (!isLiveBotChat(agent) || isHiddenHelperAgent(agent)) continue;
      if (agent.metadata?.["ask-inbox.bot-thread"] === "topic") continue;
      const candidateBot = residentBot(agent);
      if (!candidateBot) continue;
      const managedBotId = agent.metadata?.["ask-inbox.bot-id"];
      const matchesId =
        (typeof managedBotId === "string" && managedBotId.trim() === preferredBotId) ||
        candidateBot.botId === preferredBotId;
      if (!matchesId) continue;
      matches.push({
        botAgentId: agent.id,
        botName: botDisplayName(candidateBot, {
          agentTitle: agent.title,
          workspaceTitle: project?.workspaceName,
        }),
      });
    }
    if (!page.pageInfo?.hasMore) {
      sawWholeDirectory = true;
      break;
    }
    if (!page.pageInfo.nextCursor) break;
    cursor = page.pageInfo.nextCursor;
  }

  if (!sawWholeDirectory) return { kind: "incomplete" };
  if (matches.length === 0) return { kind: "not_found" };
  if (matches.length > 1) return { kind: "ambiguous" };
  return { kind: "found", target: matches[0]! };
}

function readableSpinOffError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 600);
  }
  return "交办项目协调者失败，请稍后重试";
}

export class ServerSpinOffDispatcher {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly getConfig: () => AskInboxConfig;
  private readonly waitReady?: () => Promise<unknown>;
  private readonly deliverToBot: typeof deliverPromptToOwningBot;
  private readonly onCorruptQuarantine?: () => void;
  private readonly onDispatchUpdated?: SpinOffDispatcherOptions["onDispatchUpdated"];

  private readonly entries = new Map<string, SpinOffEntry>();
  private readonly inFlight = new Map<string, Promise<AskCardSpinOffDispatch>>();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private disposed = false;
  private servicePaseo: Paseo | null = null;

  constructor(options: SpinOffDispatcherOptions = {}) {
    this.filePath = options.filePath ?? defaultFilePath();
    this.now = options.now ?? Date.now;
    this.getConfig = options.getConfig ?? (() => DEFAULT_ASK_INBOX_CONFIG);
    this.waitReady = options.waitReady;
    this.deliverToBot = options.deliverToBot ?? deliverPromptToOwningBot;
    this.onCorruptQuarantine = options.onCorruptQuarantine;
    this.onDispatchUpdated = options.onDispatchUpdated;
  }

  adoptPaseo(paseo: Paseo): void {
    if (this.disposed) return;
    this.servicePaseo = paseo;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = await readFile(this.filePath, "utf8");
        const parsed = spinOffFileSchema.parse(JSON.parse(raw));
        for (const entry of parsed.entries) {
          this.entries.set(entry.key, entry);
        }
      } catch (error) {
        if (!isMissingFile(error)) {
          await rename(this.filePath, `${this.filePath}.corrupt-${this.now()}`).catch(() => {});
          console.warn("Ask Inbox set aside an unreadable spin-off dispatch ledger", error);
          this.onCorruptQuarantine?.();
        }
      } finally {
        this.loaded = true;
        this.loadPromise = null;
      }
    })();
    return this.loadPromise;
  }

  private pruneTerminalEntries(): void {
    const cutoff = this.now() - DISPATCH_RETENTION_MS;
    const terminal: SpinOffEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state === "sent" || entry.state === "failed") {
        if (entry.updatedAtMs < cutoff) {
          this.entries.delete(entry.key);
        } else {
          terminal.push(entry);
        }
      }
    }
    if (terminal.length > DISPATCH_MAX_TERMINAL_ENTRIES) {
      terminal.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
      const overflow = terminal.length - DISPATCH_MAX_TERMINAL_ENTRIES;
      for (let i = 0; i < overflow; i += 1) {
        this.entries.delete(terminal[i]!.key);
      }
    }
  }

  private persist(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.pruneTerminalEntries();
    const snapshot = JSON.stringify({
      version: 1 as const,
      entries: [...this.entries.values()],
    });
    const run = this.writeQueue
      .catch(() => {})
      .then(async () => {
        if (this.disposed) return;
        await writeAtomicDurable(this.filePath, snapshot);
      });
    this.writeQueue = run;
    return run;
  }

  /** Persists spin-off intent durably without stalling the caller's outbox FIFO. */
  async enqueue(params: {
    readonly agentId: string;
    readonly cardId: string;
    readonly openedAt: string;
    readonly spinOffTopic: AskCardSpinOffTopic;
    readonly answerSummary?: string;
  }): Promise<{ readonly key: string; readonly entry: SpinOffEntry }> {
    await this.ensureLoaded();
    const key = buildSpinOffKey(params.agentId, params.cardId, params.openedAt);
    const existing = this.entries.get(key);
    if (existing) {
      return { key, entry: existing };
    }
    const nowMs = this.now();
    const entry: SpinOffEntry = {
      key,
      messageId: buildSpinOffMessageId(params.agentId, params.cardId, params.openedAt),
      agentId: params.agentId,
      cardId: params.cardId,
      openedAt: params.openedAt,
      spinOffTopic: params.spinOffTopic,
      answerSummary: (params.answerSummary ?? "").trim().slice(0, MAX_ANSWER_SUMMARY_CHARS),
      state: "pending",
      result: { status: "pending" },
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.entries.set(key, entry);
    await this.persist().catch((error) => {
      console.warn("Ask Inbox could not persist pending spin-off dispatch", key, error);
    });
    return { key, entry };
  }

  kick(key: string, paseo?: Paseo): void {
    if (this.disposed) return;
    // Detached background spin-off dispatch MUST prefer persistent servicePaseo over caller-scoped ctx.paseo.
    const api = this.servicePaseo ?? paseo;
    if (!api) return;
    void this.runDispatch(key, api).catch(() => {});
  }

  async enqueueAndWait(
    params: {
      readonly agentId: string;
      readonly cardId: string;
      readonly openedAt: string;
      readonly spinOffTopic: AskCardSpinOffTopic;
      readonly answerSummary?: string;
    },
    paseo: Paseo,
  ): Promise<AskCardSpinOffDispatch> {
    const { key } = await this.enqueue(params);
    return this.runDispatch(key, paseo);
  }

  async retry(
    params: {
      readonly agentId: string;
      readonly cardId: string;
      readonly openedAt: string;
      readonly spinOffTopic: AskCardSpinOffTopic;
      readonly answerSummary?: string;
    },
    paseo: Paseo,
  ): Promise<AskCardSpinOffDispatch> {
    await this.ensureLoaded();
    const key = buildSpinOffKey(params.agentId, params.cardId, params.openedAt);
    const active = this.inFlight.get(key);
    if (active) return active;

    let entry = this.entries.get(key);
    if (entry?.state === "sent" && entry.result?.status === "sent") {
      return entry.result;
    }
    const nowMs = this.now();
    if (!entry) {
      entry = {
        key,
        messageId: buildSpinOffMessageId(params.agentId, params.cardId, params.openedAt),
        agentId: params.agentId,
        cardId: params.cardId,
        openedAt: params.openedAt,
        spinOffTopic: params.spinOffTopic,
        answerSummary: (params.answerSummary ?? "").trim().slice(0, MAX_ANSWER_SUMMARY_CHARS),
        state: "pending",
        result: { status: "pending" },
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
    } else {
      entry = {
        ...entry,
        state: entry.frozenTarget ? "resolved" : "pending",
        result: { status: "pending" },
        updatedAtMs: nowMs,
      };
    }
    this.entries.set(key, entry);
    await this.persist().catch(() => {});
    return this.runDispatch(key, paseo);
  }

  async recover(paseo: Paseo): Promise<void> {
    if (this.disposed) return;
    this.servicePaseo = paseo;
    await this.waitReady?.().catch(() => {});
    if (this.disposed) return;
    await this.ensureLoaded();
    const pendingKeys = [...this.entries.values()]
      .filter((entry) => entry.state === "pending" || entry.state === "resolved")
      .map((entry) => entry.key);
    for (const key of pendingKeys) {
      if (this.disposed) return;
      this.kick(key, paseo);
    }
  }

  private runDispatch(key: string, paseo: Paseo): Promise<AskCardSpinOffDispatch> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const task = this.executeDispatch(key, paseo)
      .catch((error): AskCardSpinOffDispatch => ({
        status: "failed",
        error: readableSpinOffError(error),
      }))
      .finally(() => {
        if (this.inFlight.get(key) === task) {
          this.inFlight.delete(key);
        }
      });
    this.inFlight.set(key, task);
    return task;
  }

  private async executeDispatch(key: string, paseo: Paseo): Promise<AskCardSpinOffDispatch> {
    await this.waitReady?.().catch(() => {});
    await this.ensureLoaded();
    const entry = this.entries.get(key);
    if (!entry) {
      return { status: "failed", error: "未找到待交办的延伸议题记录" };
    }
    if (entry.state === "sent" && entry.result?.status === "sent") {
      return entry.result;
    }

    let agentTitle: string | undefined;
    try {
      const refreshed = await paseo.agents.ref(entry.agentId).refresh().catch(() => null);
      const sourceAgent = refreshed?.agent ?? null;
      if (!sourceAgent || sourceAgent.id !== entry.agentId || sourceAgent.archivedAt || isHiddenHelperAgent(sourceAgent)) {
        throw new BotHandoffPreSendError("aborted", "来源会话已归档或不可用，未交办延伸议题");
      }
      agentTitle = sourceAgent.title?.trim() || sourceAgent.id.slice(0, 8);
      const selfServerId = await paseo.hosts
        .list()
        .then((res) => res.self?.serverId ?? null)
        .catch(() => null);

      const bot = residentBot(sourceAgent);
      const isBotSideTopic =
        bot !== null && sourceAgent.metadata?.["ask-inbox.bot-thread"] === "topic";
      const isBotMain = bot !== null && !isBotSideTopic;
      const sourceBotName = bot
        ? botDisplayName(bot, {
            agentTitle: sourceAgent.title,
            workspaceTitle: refreshed?.project?.workspaceName,
          })
        : undefined;

      const buildPrompt = (fromSelfBot: boolean) =>
        formatSpinOffPrompt({
          topic: entry.spinOffTopic,
          answerSummary: entry.answerSummary,
          sourceAgentId: sourceAgent.id,
          sourceServerId: selfServerId,
          sourceWorkspaceId: sourceAgent.workspaceId ?? null,
          sourceTitle: agentTitle!,
          sourceCwd: sourceAgent.cwd ?? null,
          fromSelfBot,
        });

      const persistFrozenTarget = async (target: FrozenTarget) => {
        const current = this.entries.get(key);
        if (!current) return;
        const next: SpinOffEntry = {
          ...current,
          state: "resolved",
          frozenTarget: target,
          updatedAtMs: this.now(),
        };
        this.entries.set(key, next);
        await this.persist();
      };

      const sendToExactTarget = async (
        target: FrozenTarget,
        prompt: string,
      ): Promise<{ botServerId: string | null; botAgentId: string; botName: string }> => {
        const isRemote = Boolean(
          target.botServerId && (!selfServerId || target.botServerId !== selfServerId),
        );
        if (isRemote) {
          const remote = await paseo.hosts.client(target.botServerId!).catch(() => null);
          if (!remote) {
            throw new Error(`项目协调者所在主机当前离线或不可达（${target.botServerId}）`);
          }
          try {
            let botName = target.botName;
            if (!botName) {
              const targetSnap = await remote.agents.ref(target.botAgentId).refresh().catch(() => null);
              botName = targetSnap?.agent?.title?.trim() || "项目协调者";
            }
            await remote.agents.ref(target.botAgentId).send(prompt, {
              activeTurnBehavior: "queue",
              messageId: entry.messageId,
            });
            return {
              botServerId: target.botServerId,
              botAgentId: target.botAgentId,
              botName,
            };
          } finally {
            await remote.dispose().catch(() => {});
          }
        }
        let botName = target.botName;
        if (!botName) {
          const targetSnap = await paseo.agents.ref(target.botAgentId).refresh().catch(() => null);
          botName = targetSnap?.agent?.title?.trim() || sourceBotName || "项目协调者";
        }
        await paseo.agents.ref(target.botAgentId).send(prompt, {
          activeTurnBehavior: "queue",
          messageId: entry.messageId,
        });
        return {
          botServerId: selfServerId,
          botAgentId: target.botAgentId,
          botName,
        };
      };

      let outcome: { botServerId: string | null; botAgentId: string; botName: string };

      if (entry.frozenTarget) {
        // Crash/retry after target freeze: retry ONLY the exact frozen target with the same messageId.
        const isSelfTarget = entry.frozenTarget.botAgentId === sourceAgent.id;
        outcome = await sendToExactTarget(entry.frozenTarget, buildPrompt(isSelfTarget));
      } else if (isBotMain) {
        // Resident Bot main session: deliverPromptToOwningBot excludes sourceAgentId, so queue directly to self.
        const selfTarget: FrozenTarget = {
          botServerId: selfServerId,
          botAgentId: sourceAgent.id,
          botName: sourceBotName,
        };
        await persistFrozenTarget(selfTarget);
        outcome = await sendToExactTarget(selfTarget, buildPrompt(true));
      } else if (isBotSideTopic) {
        // Resident Bot side topic: target strictly this Bot's live non-topic main session;
        // if absent/archived, fall back strictly to self (never another side topic or unrelated Bot).
        const rawManagedBotId = sourceAgent.metadata?.["ask-inbox.bot-id"];
        const preferredBotId =
          (typeof rawManagedBotId === "string" && rawManagedBotId.trim()
            ? rawManagedBotId.trim()
            : null) ?? bot.botId;
        if (!preferredBotId) {
          const selfTarget: FrozenTarget = {
            botServerId: selfServerId,
            botAgentId: sourceAgent.id,
            botName: sourceBotName,
          };
          await persistFrozenTarget(selfTarget);
          outcome = await sendToExactTarget(selfTarget, buildPrompt(true));
        } else {
          const mainLookup = await findOwnBotMainSession(paseo, preferredBotId, sourceAgent.id);
          if (mainLookup.kind === "found") {
            const mainTarget: FrozenTarget = {
              botServerId: selfServerId,
              botAgentId: mainLookup.target.botAgentId,
              botName: mainLookup.target.botName,
            };
            await persistFrozenTarget(mainTarget);
            outcome = await sendToExactTarget(mainTarget, buildPrompt(false));
          } else if (mainLookup.kind === "not_found") {
            const selfTarget: FrozenTarget = {
              botServerId: selfServerId,
              botAgentId: sourceAgent.id,
              botName: sourceBotName,
            };
            await persistFrozenTarget(selfTarget);
            outcome = await sendToExactTarget(selfTarget, buildPrompt(true));
          } else if (mainLookup.kind === "ambiguous") {
            throw new BotHandoffPreSendError(
              "ambiguous_target",
              `归属 Bot 主会话匹配不唯一，存在多个主会话（${preferredBotId}）`,
            );
          } else {
            throw new BotHandoffPreSendError(
              "incomplete_scan",
              `Bot 目录未完整扫描，暂无法确认主会话（${preferredBotId}）`,
            );
          }
        }
      } else {
        // Ordinary task / workspace session: reuse standard owning-Bot resolution with pre-send freeze.
        const config = this.getConfig();
        const labels = (sourceAgent.labels as Record<string, string> | null | undefined) ?? {};
        const ownerRule = findMatchingProjectRule({
          cwd: sourceAgent.cwd,
          agentTitle,
          rules: config.projectRules,
        });
        const reportToChatId = await resolveReportToChatId(paseo, sourceAgent);
        const wrappedPaseo = wrapPaseoForPreSendFreeze(paseo, selfServerId, async (target) => {
          await persistFrozenTarget(target);
        });
        outcome = await this.deliverToBot({
          paseo: wrappedPaseo,
          sourceAgentId: sourceAgent.id,
          cwd: sourceAgent.cwd ?? null,
          parentAgentId: labels[PARENT_AGENT_ID_LABEL_KEY] ?? null,
          parentServerId: labels[PARENT_SERVER_ID_LABEL_KEY] ?? null,
          reportToChatId,
          preferredBotId: ownerRule?.botId ?? null,
          preferredBotMatch: ownerRule?.botMatch ?? null,
          prompt: buildPrompt(false),
          messageId: entry.messageId,
        });
      }

      const sentAt = new Date(this.now()).toISOString();
      const dispatch: AskCardSpinOffDispatch = {
        status: "sent",
        botName: outcome.botName,
        botServerId: outcome.botServerId,
        botAgentId: outcome.botAgentId,
        sentAt,
      };
      const latest = this.entries.get(key) ?? entry;
      this.entries.set(key, {
        ...latest,
        state: "sent",
        frozenTarget: {
          botServerId: outcome.botServerId,
          botAgentId: outcome.botAgentId,
          botName: outcome.botName,
        },
        result: dispatch,
        updatedAtMs: this.now(),
      });
      await this.persist().catch(() => {});
      await Promise.resolve(
        this.onDispatchUpdated?.({
          agentId: entry.agentId,
          cardId: entry.cardId,
          openedAt: entry.openedAt,
          dispatch,
          topic: entry.spinOffTopic,
          agentTitle,
        }),
      ).catch(() => {});
      return dispatch;
    } catch (error) {
      const message = readableSpinOffError(error);
      const latest = this.entries.get(key) ?? entry;
      // Clear frozenTarget only if failure was strictly pre-send (so a later retry can resolve cleanly).
      const preSend = isBotHandoffPreSendError(error);
      const dispatch: AskCardSpinOffDispatch = {
        status: "failed",
        ...(latest.frozenTarget?.botName ? { botName: latest.frozenTarget.botName } : {}),
        ...(latest.frozenTarget?.botServerId !== undefined
          ? { botServerId: latest.frozenTarget.botServerId }
          : {}),
        ...(latest.frozenTarget?.botAgentId ? { botAgentId: latest.frozenTarget.botAgentId } : {}),
        error: message,
      };
      this.entries.set(key, {
        ...latest,
        state: "failed",
        ...(preSend ? { frozenTarget: undefined } : {}),
        result: dispatch,
        updatedAtMs: this.now(),
      });
      await this.persist().catch(() => {});
      await Promise.resolve(
        this.onDispatchUpdated?.({
          agentId: entry.agentId,
          cardId: entry.cardId,
          openedAt: entry.openedAt,
          dispatch,
          topic: entry.spinOffTopic,
          agentTitle,
        }),
      ).catch(() => {});
      return dispatch;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.writeQueue.catch(() => {});
  }

  getEntryForTests(key: string): SpinOffEntry | undefined {
    return this.entries.get(key);
  }
}

export { formatSpinOffLabel };
