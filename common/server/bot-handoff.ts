// Shared by two plugins: edit common/server/bot-handoff.ts, then run `node scripts/sync-common.mjs`.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  botDisplayName,
  botGroupKey,
  isHiddenHelperAgent,
  isLiveBotChat,
  pickPrimary,
  reportsDisabled,
  reportTargetChatId,
  residentBot,
  type BotIdentity,
  type BotSession,
} from "../shared/bot-identity";

type Paseo = PluginHandlerContext["paseo"];
type AgentEntry = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number];

const MAX_PAGES = 5;
const LOCAL_HOST_KEY = "__local__";

interface RoutingHealth {
  routingDegraded?: boolean;
  routingDegradedReason?: string;
}

function degraded(reason: string): RoutingHealth {
  return { routingDegraded: true, routingDegradedReason: reason };
}

export interface BotTarget extends RoutingHealth {
  agentId: string;
  botName: string;
}

export type BotHandoffPreSendCode =
  | "incomplete_scan"
  | "not_found"
  | "ambiguous_target"
  | "missing_target_spec"
  | "host_unreachable"
  | "aborted";

/** Structured error thrown strictly before any message leaves the host. */
export class BotHandoffPreSendError extends Error {
  readonly code: BotHandoffPreSendCode;
  readonly isBotHandoffPreSend = true;

  constructor(code: BotHandoffPreSendCode, message: string) {
    super(message);
    this.name = "BotHandoffPreSendError";
    this.code = code;
  }
}

export function isBotHandoffPreSendError(err: unknown): err is BotHandoffPreSendError {
  return (
    err instanceof BotHandoffPreSendError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { isBotHandoffPreSend?: unknown }).isBotHandoffPreSend === true)
  );
}

interface BotChat {
  readonly agent: AgentEntry["agent"];
  readonly bot: BotIdentity;
  readonly target: BotTarget;
}

interface HostBotDirectory {
  readonly hostId: string;
  readonly isLocal: boolean;
  readonly idMatches: readonly BotChat[];
  readonly paMatch: BotChat | null;
  readonly paMatches: readonly BotChat[];
  readonly paPrimary: BotChat | null;
  readonly paPrimaries: readonly BotChat[];
  readonly paSecondary: BotChat | null;
  readonly otherBots: readonly BotChat[];
  readonly sawWholeDirectory: boolean;
}

type ActivePaseoBotCheck = (botId: string) => Promise<boolean> | boolean;

function resolvePaseoHome(): string {
  return process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
}

/** Reads active (non-archived) bot IDs from paseo-bots host settings; fails closed when absent. */
export async function readActivePaseoBotIds(paseoHome = resolvePaseoHome()): Promise<Set<string>> {
  const path = join(paseoHome, "plugin-settings", "paseo-bots", "bots.json");
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as {
      values?: { bots?: unknown };
    };
    const bots = raw?.values?.bots;
    if (!Array.isArray(bots)) return new Set();
    const active = new Set<string>();
    for (const entry of bots) {
      if (!entry || typeof entry !== "object") continue;
      const { id, archived } = entry as { id?: unknown; archived?: unknown };
      if (typeof id === "string" && id.trim() && archived !== true) {
        active.add(id.trim());
      }
    }
    return active;
  } catch {
    return new Set();
  }
}

function defaultActivePaseoBotCheck(): ActivePaseoBotCheck {
  let cached: Promise<Set<string>> | null = null;
  return async (botId: string) => {
    cached ??= readActivePaseoBotIds();
    return (await cached).has(botId);
  };
}

export async function resolveReportToChatId(
  paseo: Pick<Paseo, "workspaces">,
  session: BotSession & {
    readonly id: string;
    readonly workspaceId?: string | null;
    readonly createdAt?: string | null;
  },
): Promise<string | null> {
  if (reportsDisabled(session)) return null;
  const direct = reportTargetChatId(session);
  if (direct) return direct;
  if (!session.workspaceId) return null;
  const workspace = await paseo.workspaces.ref(session.workspaceId).refresh().catch(() => null);
  return workspace ? reportTargetChatId(session, workspace) : null;
}

function basenameToken(cwd: string | null | undefined): string {
  if (!cwd) return "";
  const cleaned = cwd.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").trim().toLowerCase();
}

function contains(value: string | null | undefined, hint: string): boolean {
  return (value ?? "").toLowerCase().includes(hint.toLowerCase());
}

function asBotChat(
  { agent, project }: Pick<AgentEntry, "agent"> & Partial<AgentEntry>,
  excludeAgentId?: string | null,
): BotChat | null {
  if (excludeAgentId && agent.id === excludeAgentId) return null;
  if (!isLiveBotChat(agent) || isHiddenHelperAgent(agent)) return null;
  const bot = residentBot(agent);
  if (!bot) return null;
  const botName = botDisplayName(bot, {
    agentTitle: agent.title,
    workspaceTitle: project?.workspaceName,
  });
  return { agent, bot, target: { agentId: agent.id, botName } };
}

async function readBotChat(
  api: Pick<Paseo, "agents">,
  agentId: string | null | undefined,
  excludeAgentId?: string | null,
): Promise<BotChat | null> {
  if (!agentId || (excludeAgentId && agentId === excludeAgentId)) return null;
  const refreshed = await api.agents.ref(agentId).refresh().catch(() => null);
  return refreshed?.agent?.id === agentId
    ? asBotChat({ agent: refreshed.agent, project: refreshed.project ?? undefined }, excludeAgentId)
    : null;
}

async function readReportToBotChat(
  api: Pick<Paseo, "agents">,
  reportToChatId: string | null | undefined,
  excludeAgentId: string | null | undefined,
  isActivePaseoBot: ActivePaseoBotCheck,
): Promise<BotChat | null> {
  const chat = await readBotChat(api, reportToChatId, excludeAgentId);
  if (!chat || chat.bot.source !== "paseo-bots" || !chat.bot.botId) return null;
  return (await isActivePaseoBot(chat.bot.botId)) ? chat : null;
}

function matchesExactBotId(chat: BotChat, preferredBotId: string): boolean {
  const managedBotId = chat.agent.metadata?.["ask-inbox.bot-id"];
  if (typeof managedBotId === "string" && managedBotId.trim() === preferredBotId) {
    return true;
  }
  return chat.bot.botId === preferredBotId;
}

async function collectHostDirectory(
  api: Pick<Paseo, "agents">,
  hostId: string,
  options: {
    readonly isLocal: boolean;
    readonly excludeAgentId?: string | null;
    readonly preferredBotId?: string | null;
    readonly preferredBotMatch?: string | null;
    readonly repoToken?: string | null;
  },
): Promise<HostBotDirectory> {
  const preferredId = options.preferredBotId?.trim() || "";
  const preferredMatch = options.preferredBotMatch?.trim() || "";
  const repoToken = options.repoToken?.trim().toLowerCase() || "";
  const idMatches: BotChat[] = [];
  const otherBots: BotChat[] = [];
  const paMatches: BotChat[] = [];
  const paPrimaries: BotChat[] = [];
  let paMatch: BotChat | null = null;
  let paPrimary: BotChat | null = null;
  let paSecondary: BotChat | null = null;
  let sawWholeDirectory = false;
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    const page = await api.agents.list({
      includeBackground: true,
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    }).catch(() => null);
    if (!page) break;

    for (const entry of page.entries) {
      const chat = asBotChat(entry, options.excludeAgentId);
      if (!chat) continue;
      const { agent, bot } = chat;
      if (preferredId && matchesExactBotId(chat, preferredId)) {
        idMatches.push(chat);
      }
      if (bot.source !== "personal-assistants") {
        otherBots.push(chat);
        continue;
      }
      const matchesPreferred = preferredMatch
        ? contains(agent.title, preferredMatch) || contains(agent.cwd, preferredMatch)
        : false;
      if (matchesPreferred) {
        paMatches.push(chat);
      }
      const matchesOwner = preferredMatch
        ? matchesPreferred
        : Boolean(repoToken && agent.title?.trim().toLowerCase() === repoToken);
      if (matchesOwner) {
        paMatch ??= chat;
      }
      if (bot.isPrimary) {
        paPrimary ??= chat;
        paPrimaries.push(chat);
        continue;
      }
      paSecondary ??= chat;
    }
    if (!page.pageInfo?.hasMore) sawWholeDirectory = true;
    if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
    cursor = page.pageInfo.nextCursor;
  }

  return {
    hostId,
    isLocal: options.isLocal,
    idMatches,
    paMatch,
    paMatches,
    paPrimary,
    paPrimaries,
    paSecondary,
    otherBots,
    sawWholeDirectory,
  };
}

async function filterActiveOtherBots(
  list: readonly { hostId: string; isLocal: boolean; chat: BotChat }[],
  isActivePaseoBot: ActivePaseoBotCheck,
): Promise<Array<{ hostId: string; isLocal: boolean; chat: BotChat }>> {
  const active: Array<{ hostId: string; isLocal: boolean; chat: BotChat }> = [];
  for (const entry of list) {
    // Local paseo-bots settings (bots.json) reflect only this host; never use them to drop live remote bots.
    if (entry.isLocal && entry.chat.bot.source === "paseo-bots") {
      const botId = entry.chat.bot.botId;
      if (!botId || !(await isActivePaseoBot(botId))) continue;
    }
    active.push(entry);
  }
  return active;
}

function isBotSideTopic(agent: Pick<AgentEntry["agent"], "metadata">): boolean {
  return agent.metadata?.["ask-inbox.bot-thread"] === "topic";
}

function preferMainThreadFirst<T extends { readonly chat: BotChat }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => Number(isBotSideTopic(a.chat.agent)) - Number(isBotSideTopic(b.chat.agent)));
}

/**
 * Unifies candidates belonging to the same self-authored ask-inbox Bot even when an imported
 * legacy main session carries `personal-assistants.*` alongside `ask-inbox.bot-id` while its
 * newer side topics carry `bot-identity.*` + `ask-inbox.bot-id`.
 */
function candidateIdentityKey(hostId: string, chat: BotChat): string {
  const managedBotId = chat.agent.metadata?.["ask-inbox.bot-id"];
  if (typeof managedBotId === "string" && managedBotId.trim()) {
    return `${hostId}:ask-inbox:${managedBotId.trim()}`;
  }
  return chat.bot.source === "personal-assistants"
    ? `${hostId}:pa:${chat.target.agentId}`
    : `${hostId}:${botGroupKey(chat.bot)}`;
}

async function selectBotFromDirectories(
  directories: readonly HostBotDirectory[],
  options: {
    readonly preferredBotId?: string | null;
    readonly preferredBotMatch?: string | null;
    readonly allHostsScanned: boolean;
    readonly isActivePaseoBot: ActivePaseoBotCheck;
  },
): Promise<{ readonly hostId: string; readonly target: BotTarget } | null> {
  const preferredId = options.preferredBotId?.trim() || "";
  const preferredMatch = options.preferredBotMatch?.trim() || "";
  const complete = options.allHostsScanned && directories.every((dir) => dir.sawWholeDirectory);

  if (preferredId) {
    const rawIdMatches = directories.flatMap((dir) =>
      dir.idMatches.map((chat) => ({ hostId: dir.hostId, isLocal: dir.isLocal, chat })),
    );
    const activeIdMatches = preferMainThreadFirst(
      await filterActiveOtherBots(rawIdMatches, options.isActivePaseoBot),
    );
    const [picked] = activeIdMatches;
    if (
      picked &&
      (complete || picked.chat.bot.source === "personal-assistants") &&
      new Set(activeIdMatches.map(({ hostId, chat }) => candidateIdentityKey(hostId, chat))).size === 1
    ) {
      return { hostId: picked.hostId, target: picked.chat.target };
    }
    // When an explicit botId was requested and the scan is incomplete, fail closed so
    // an unreachable remote exact match is never shadowed by a local fuzzy name match.
    if (!complete) {
      return null;
    }
  }

  const match = (target: BotTarget) => preferredId
    ? { ...target, ...degraded("preferred_bot_unavailable") }
    : target;
  const fallback = (target: BotTarget) => preferredMatch || preferredId
    ? { ...target, ...degraded("preferred_bot_unavailable") }
    : target;

  for (const dir of directories) {
    if (dir.paMatch) return { hostId: dir.hostId, target: match(dir.paMatch.target) };
  }

  // Non-PA bots have no ownership hints, so a guess or an unseen second match must not receive work.
  if (complete && preferredMatch) {
    const rawMatches = directories.flatMap((dir) =>
      dir.otherBots
        .filter(({ target }) => contains(target.botName, preferredMatch))
        .map((chat) => ({ hostId: dir.hostId, isLocal: dir.isLocal, chat })),
    );
    const matches = preferMainThreadFirst(
      await filterActiveOtherBots(rawMatches, options.isActivePaseoBot),
    );
    const [newest] = matches;
    if (
      newest &&
      new Set(matches.map(({ hostId, chat }) => candidateIdentityKey(hostId, chat))).size === 1
    ) {
      return { hostId: newest.hostId, target: match(newest.chat.target) };
    }
  }

  for (const dir of directories) {
    if (dir.paPrimary) return { hostId: dir.hostId, target: fallback(dir.paPrimary.target) };
  }

  if (complete) {
    const rawOtherPrimaries = directories.flatMap((dir) =>
      dir.otherBots
        .filter(({ bot }) => bot.isPrimary)
        .map((chat) => ({ hostId: dir.hostId, isLocal: dir.isLocal, chat })),
    );
    const activeOtherPrimaries = await filterActiveOtherBots(
      rawOtherPrimaries,
      options.isActivePaseoBot,
    );
    const picked = pickPrimary(
      activeOtherPrimaries.map(({ hostId, chat }) => ({
        hostId,
        bot: chat.bot,
        target: chat.target,
      })),
    );
    if (picked) return { hostId: picked.hostId, target: fallback(picked.target) };
  }

  for (const dir of directories) {
    if (dir.paSecondary) return { hostId: dir.hostId, target: fallback(dir.paSecondary.target) };
  }

  return null;
}

export async function findBotOnApi(
  api: Paseo,
  options: {
    preferredAgentId: string | null;
    reportToChatId?: string | null;
    excludeAgentId?: string | null;
    preferredBotId?: string | null;
    preferredBotMatch?: string | null;
    repoToken?: string | null;
    isActivePaseoBot?: ActivePaseoBotCheck;
  },
): Promise<BotTarget | null> {
  const isActivePaseoBot = options.isActivePaseoBot ?? defaultActivePaseoBotCheck();
  const parent = await readBotChat(api, options.preferredAgentId, options.excludeAgentId);
  if (parent) return parent.target;

  if (options.reportToChatId) {
    const reported = await readReportToBotChat(
      api,
      options.reportToChatId,
      options.excludeAgentId,
      isActivePaseoBot,
    );
    if (reported) return reported.target;
  }

  const dir = await collectHostDirectory(api, LOCAL_HOST_KEY, {
    isLocal: true,
    excludeAgentId: options.excludeAgentId,
    preferredBotId: options.preferredBotId,
    preferredBotMatch: options.preferredBotMatch,
    repoToken: options.repoToken,
  });
  return (
    await selectBotFromDirectories([dir], {
      preferredBotId: options.preferredBotId,
      preferredBotMatch: options.preferredBotMatch,
      allHostsScanned: true,
      isActivePaseoBot,
    })
  )?.target ?? null;
}

async function selectStrictBotFromDirectories(
  directories: readonly HostBotDirectory[],
  options: {
    readonly preferredBotId?: string | null;
    readonly preferredBotMatch?: string | null;
    readonly requirePrimaryBot?: boolean;
    readonly allHostsScanned: boolean;
    readonly isActivePaseoBot: ActivePaseoBotCheck;
  },
): Promise<{ readonly hostId: string; readonly target: BotTarget }> {
  const preferredId = options.preferredBotId?.trim() || "";
  const preferredMatch = options.preferredBotMatch?.trim() || "";
  const targetLabel = preferredId || preferredMatch;
  const complete = options.allHostsScanned && directories.every((dir) => dir.sawWholeDirectory);
  if (!complete) {
    throw new BotHandoffPreSendError(
      "incomplete_scan",
      targetLabel
        ? `Bot 目录未完整扫描，已停止投递（${targetLabel}）`
        : "Bot 目录未完整扫描，已停止投递",
    );
  }

  if (preferredId) {
    const rawIdMatches = directories.flatMap((dir) =>
      dir.idMatches.map((chat) => ({ hostId: dir.hostId, isLocal: dir.isLocal, chat })),
    );
    const candidates = preferMainThreadFirst(
      await filterActiveOtherBots(rawIdMatches, options.isActivePaseoBot),
    );
    if (candidates.length === 0) {
      throw new BotHandoffPreSendError("not_found", `未找到归属 Bot（${preferredId}）`);
    }
    const distinctKeys = new Set(
      candidates.map(({ hostId, chat }) => candidateIdentityKey(hostId, chat)),
    );
    if (distinctKeys.size > 1) {
      throw new BotHandoffPreSendError(
        "ambiguous_target",
        `归属 Bot 匹配不唯一，存在多个匹配项（${preferredId}）`,
      );
    }
    const [picked] = candidates;
    return { hostId: picked!.hostId, target: picked!.chat.target };
  }

  if (preferredMatch) {
    const paMatches = directories.flatMap((dir) =>
      dir.paMatches.map((chat) => ({ hostId: dir.hostId, chat })),
    );
    const rawOtherMatches = directories.flatMap((dir) =>
      dir.otherBots
        .filter(({ target }) => contains(target.botName, preferredMatch))
        .map((chat) => ({ hostId: dir.hostId, isLocal: dir.isLocal, chat })),
    );
    const otherMatches = preferMainThreadFirst(
      await filterActiveOtherBots(rawOtherMatches, options.isActivePaseoBot),
    );
    // H1: Unify candidates across ALL bot sources so a PA bot never silently wins over a colliding active bot.
    const candidates = preferMainThreadFirst([...paMatches, ...otherMatches]);
    if (candidates.length === 0) {
      throw new BotHandoffPreSendError("not_found", `未找到归属 Bot（${preferredMatch}）`);
    }
    const distinctKeys = new Set(
      candidates.map(({ hostId, chat }) => candidateIdentityKey(hostId, chat)),
    );
    if (distinctKeys.size > 1) {
      throw new BotHandoffPreSendError(
        "ambiguous_target",
        `归属 Bot 匹配不唯一，存在多个匹配项（${preferredMatch}）`,
      );
    }
    const [picked] = candidates;
    return { hostId: picked!.hostId, target: picked!.chat.target };
  }

  if (options.requirePrimaryBot) {
    const paPrimaries = directories.flatMap((dir) =>
      dir.paPrimaries.map((chat) => ({ hostId: dir.hostId, chat })),
    );
    const rawOtherPrimaries = directories.flatMap((dir) =>
      dir.otherBots
        .filter(({ bot }) => bot.isPrimary)
        .map((chat) => ({ hostId: dir.hostId, isLocal: dir.isLocal, chat })),
    );
    const otherPrimaries = await filterActiveOtherBots(rawOtherPrimaries, options.isActivePaseoBot);
    const allPrimaries = [...paPrimaries, ...otherPrimaries];
    if (allPrimaries.length === 0) {
      throw new BotHandoffPreSendError("not_found", "未找到主 Bot");
    }
    const distinctKeys = new Set(
      allPrimaries.map(({ hostId, chat }) => candidateIdentityKey(hostId, chat)),
    );
    if (distinctKeys.size > 1) {
      throw new BotHandoffPreSendError("ambiguous_target", "主 Bot 存在多个匹配项，已停止投递");
    }
    const [picked] = allPrimaries;
    return { hostId: picked!.hostId, target: picked!.chat.target };
  }

  throw new BotHandoffPreSendError(
    "missing_target_spec",
    "严格归属模式需要明确指定归属 Bot 或主 Bot",
  );
}

export async function deliverPromptToOwningBot(params: {
  paseo: Paseo;
  sourceAgentId?: string | null;
  cwd: string | null;
  parentAgentId: string | null;
  parentServerId: string | null;
  reportToChatId: string | null;
  preferredBotId?: string | null;
  preferredBotMatch: string | null;
  preferredServerId?: string | null;
  requirePrimaryBot?: boolean;
  strictOwner?: boolean;
  prompt: string;
  messageId: string;
  canSend?: () => Promise<boolean>;
  abortedMessage?: string;
  isActivePaseoBot?: ActivePaseoBotCheck;
}): Promise<RoutingHealth & { botServerId: string | null; botName: string; botAgentId: string }> {
  const preferredBotId = params.preferredBotId?.trim() || null;
  const preferredBotMatch = params.preferredBotMatch?.trim() || null;
  const targetLabel = preferredBotId || preferredBotMatch;
  const preferredServerId = params.preferredServerId?.trim() || null;
  const repoToken = basenameToken(params.cwd);
  const excludeAgentId = params.sourceAgentId ?? null;
  const isActivePaseoBot = params.isActivePaseoBot ?? defaultActivePaseoBotCheck();

  const directory = await params.paseo.hosts.list().catch(() => null);
  const selfServerId = directory?.self?.serverId ?? null;

  let fallbackReason: string | undefined;
  const send = async (api: Pick<Paseo, "agents">, bot: BotTarget, resolvedServerId: string | null) => {
    if (params.canSend && !(await params.canSend())) {
      throw new BotHandoffPreSendError("aborted", params.abortedMessage ?? "本次交办已取消");
    }
    await api.agents.ref(bot.agentId).send(params.prompt, {
      activeTurnBehavior: "queue",
      messageId: params.messageId,
    });
    const reason = fallbackReason ?? bot.routingDegradedReason ??
      (preferredServerId && preferredServerId !== resolvedServerId ? "preferred_host_unavailable" : undefined);
    return {
      botServerId: resolvedServerId, botName: bot.botName, botAgentId: bot.agentId,
      ...(reason ? degraded(reason) : {}),
    };
  };

  if (params.strictOwner) {
    if (preferredServerId) {
      if (selfServerId && preferredServerId === selfServerId) {
        const localDir = await collectHostDirectory(params.paseo, selfServerId, {
          isLocal: true,
          excludeAgentId,
          preferredBotId,
          preferredBotMatch,
          repoToken: null,
        });
        const chosen = await selectStrictBotFromDirectories([localDir], {
          preferredBotId,
          preferredBotMatch,
          requirePrimaryBot: params.requirePrimaryBot,
          allHostsScanned: true,
          isActivePaseoBot,
        });
        return await send(params.paseo, chosen.target, selfServerId);
      }
      const targetHost = (directory?.hosts ?? []).find(
        (h) => h.serverId === preferredServerId && h.enabled && h.status === "online",
      );
      if (!targetHost) {
        throw new BotHandoffPreSendError(
          "host_unreachable",
          `归属 Bot 所在主机当前离线或不可达（${preferredServerId}）`,
        );
      }
      const remote = await params.paseo.hosts.client(preferredServerId).catch(() => null);
      if (!remote) {
        throw new BotHandoffPreSendError(
          "host_unreachable",
          `归属 Bot 所在主机当前离线或不可达（${preferredServerId}）`,
        );
      }
      try {
        const remoteDir = await collectHostDirectory(remote, preferredServerId, {
          isLocal: false,
          preferredBotId,
          preferredBotMatch,
          repoToken: null,
        });
        const chosen = await selectStrictBotFromDirectories([remoteDir], {
          preferredBotId,
          preferredBotMatch,
          requirePrimaryBot: params.requirePrimaryBot,
          allHostsScanned: true,
          isActivePaseoBot,
        });
        return await send(remote, chosen.target, preferredServerId);
      } finally {
        await remote.dispose().catch(() => {});
      }
    }

    const localDir = await collectHostDirectory(params.paseo, LOCAL_HOST_KEY, {
      isLocal: true,
      excludeAgentId,
      preferredBotId,
      preferredBotMatch,
      repoToken: null,
    });
    const remoteHosts = (directory?.hosts ?? []).filter(
      (h) => h.enabled && h.status === "online" && h.serverId && h.serverId !== selfServerId,
    );
    const hasUnscannableEnabledHost = (directory?.hosts ?? []).some(
      (h) => h.enabled && (!h.serverId || (h.serverId !== selfServerId && h.status !== "online")),
    );
    const directories: HostBotDirectory[] = [localDir];
    let allHostsScanned = directory !== null && !hasUnscannableEnabledHost;

    for (const host of remoteHosts) {
      const serverId = host.serverId!;
      const remote = await params.paseo.hosts.client(serverId).catch(() => null);
      if (!remote) {
        allHostsScanned = false;
        continue;
      }
      try {
        directories.push(
          await collectHostDirectory(remote, serverId, {
            isLocal: false,
            preferredBotId,
            preferredBotMatch,
            repoToken: null,
          }),
        );
      } finally {
        await remote.dispose().catch(() => {});
      }
    }

    const chosen = await selectStrictBotFromDirectories(directories, {
      preferredBotId,
      preferredBotMatch,
      requirePrimaryBot: params.requirePrimaryBot,
      allHostsScanned,
      isActivePaseoBot,
    });
    if (chosen.hostId === LOCAL_HOST_KEY) {
      return await send(params.paseo, chosen.target, selfServerId);
    }
    const remote = await params.paseo.hosts.client(chosen.hostId).catch(() => null);
    if (!remote) {
      throw new BotHandoffPreSendError(
        "host_unreachable",
        `归属 Bot 所在主机当前离线或不可达（${chosen.hostId}）`,
      );
    }
    try {
      return await send(remote, chosen.target, chosen.hostId);
    } finally {
      await remote.dispose().catch(() => {});
    }
  }

  if (params.parentAgentId) {
    const parentIsRemote = Boolean(
      params.parentServerId && (!selfServerId || params.parentServerId !== selfServerId),
    );
    if (parentIsRemote) {
      const remote = await params.paseo.hosts.client(params.parentServerId!).catch(() => null);
      if (remote) {
        try {
          const parent = await readBotChat(remote, params.parentAgentId);
          if (parent) return await send(remote, parent.target, params.parentServerId);
        } finally {
          await remote.dispose().catch(() => {});
        }
      }
    } else {
      const parent = await readBotChat(params.paseo, params.parentAgentId, excludeAgentId);
      if (parent) return await send(params.paseo, parent.target, selfServerId);
    }
  }

  if (params.parentAgentId) fallbackReason = "parent_bot_unavailable";
  if (params.reportToChatId) {
    const reported = await readReportToBotChat(
      params.paseo,
      params.reportToChatId,
      excludeAgentId,
      isActivePaseoBot,
    );
    if (reported) return await send(params.paseo, reported.target, selfServerId);
    fallbackReason ??= "report_bot_unavailable";
  }

  const localDir = await collectHostDirectory(params.paseo, LOCAL_HOST_KEY, {
    isLocal: true,
    excludeAgentId,
    preferredBotId,
    preferredBotMatch,
    repoToken,
  });
  if (localDir.idMatches.length > 0) {
    const localIdHit = await selectBotFromDirectories([localDir], {
      preferredBotId,
      preferredBotMatch: null,
      allHostsScanned: true,
      isActivePaseoBot,
    });
    if (localIdHit) return await send(params.paseo, localIdHit.target, selfServerId);
  }
  if (localDir.paMatch && !preferredBotId) return await send(params.paseo, localDir.paMatch.target, selfServerId);
  if (localDir.paPrimary && !preferredBotId && !preferredBotMatch && !repoToken) {
    return await send(params.paseo, localDir.paPrimary.target, selfServerId);
  }

  const remoteHosts = (directory?.hosts ?? []).filter(
    (h) => h.enabled && h.status === "online" && h.serverId && h.serverId !== selfServerId,
  );
  const hasUnscannableEnabledHost = (directory?.hosts ?? []).some(
    (h) => h.enabled && (!h.serverId || (h.serverId !== selfServerId && h.status !== "online")),
  );
  const directories: HostBotDirectory[] = [localDir];
  let allHostsScanned = directory !== null && !hasUnscannableEnabledHost;

  for (const host of remoteHosts) {
    const serverId = host.serverId!;
    const remote = await params.paseo.hosts.client(serverId).catch(() => null);
    if (!remote) {
      allHostsScanned = false;
      continue;
    }
    try {
      directories.push(
        await collectHostDirectory(remote, serverId, {
          isLocal: false,
          preferredBotId,
          preferredBotMatch,
          repoToken,
        }),
      );
    } finally {
      await remote.dispose().catch(() => {});
    }
  }

  const chosen = await selectBotFromDirectories(directories, {
    preferredBotId,
    preferredBotMatch,
    allHostsScanned,
    isActivePaseoBot,
  });
  if (!chosen) {
    const complete = allHostsScanned && directories.every((dir) => dir.sawWholeDirectory);
    if (!complete) {
      throw new BotHandoffPreSendError(
        "incomplete_scan",
        targetLabel
          ? `Bot 目录未完整扫描，暂无法确认归属 Bot（${targetLabel}）`
          : "Bot 目录未完整扫描，暂无法确认归属 Bot",
      );
    }
    throw new BotHandoffPreSendError(
      "not_found",
      targetLabel ? `未找到归属 Bot（${targetLabel}）` : "未找到归属 Bot",
    );
  }
  if (chosen.hostId === LOCAL_HOST_KEY) {
    return await send(params.paseo, chosen.target, selfServerId);
  }

  const remote = await params.paseo.hosts.client(chosen.hostId).catch(() => null);
  if (!remote) {
    throw new BotHandoffPreSendError(
      "host_unreachable",
      targetLabel ? `未找到归属 Bot（${targetLabel}）` : "未找到归属 Bot",
    );
  }
  try {
    return await send(remote, chosen.target, chosen.hostId);
  } finally {
    await remote.dispose().catch(() => {});
  }
}
