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
  reportTargetChatId,
  residentBot,
  type BotIdentity,
  type BotSession,
} from "../shared/bot-identity";

type Paseo = PluginHandlerContext["paseo"];
type AgentEntry = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number];

const MAX_PAGES = 5;
const LOCAL_HOST_KEY = "__local__";

export interface BotTarget {
  agentId: string;
  botName: string;
}

interface BotChat {
  readonly agent: AgentEntry["agent"];
  readonly bot: BotIdentity;
  readonly target: BotTarget;
}

interface HostBotDirectory {
  readonly hostId: string;
  readonly paMatch: BotChat | null;
  readonly paPrimary: BotChat | null;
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
  if (session.labels?.["paseo-bots.report-on-finish"] === "false") return null;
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

async function collectHostDirectory(
  api: Pick<Paseo, "agents">,
  hostId: string,
  options: {
    readonly excludeAgentId?: string | null;
    readonly preferredBotMatch?: string | null;
    readonly repoToken?: string | null;
  },
): Promise<HostBotDirectory> {
  const preferredMatch = options.preferredBotMatch?.trim() || "";
  const repoToken = options.repoToken?.trim().toLowerCase() || "";
  const otherBots: BotChat[] = [];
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
      if (bot.source !== "personal-assistants") {
        otherBots.push(chat);
        continue;
      }
      if (bot.isPrimary) {
        paPrimary ??= chat;
        continue;
      }
      const matchesOwner = preferredMatch
        ? contains(agent.title, preferredMatch) || contains(agent.cwd, preferredMatch)
        : repoToken && agent.title?.trim().toLowerCase() === repoToken;
      if (matchesOwner) {
        paMatch ??= chat;
      }
      paSecondary ??= chat;
    }
    if (!page.pageInfo?.hasMore) sawWholeDirectory = true;
    if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
    cursor = page.pageInfo.nextCursor;
  }

  return { hostId, paMatch, paPrimary, paSecondary, otherBots, sawWholeDirectory };
}

function selectBotFromDirectories(
  directories: readonly HostBotDirectory[],
  options: {
    readonly preferredBotMatch?: string | null;
    readonly allHostsScanned: boolean;
  },
): { readonly hostId: string; readonly target: BotTarget } | null {
  const preferredMatch = options.preferredBotMatch?.trim() || "";

  for (const dir of directories) {
    if (dir.paMatch) return { hostId: dir.hostId, target: dir.paMatch.target };
  }

  const complete = options.allHostsScanned && directories.every((dir) => dir.sawWholeDirectory);
  // Non-PA bots have no ownership hints, so a guess or an unseen second match must not receive work.
  if (complete && preferredMatch) {
    const matches = directories.flatMap((dir) =>
      dir.otherBots
        .filter(({ target }) => contains(target.botName, preferredMatch))
        .map((chat) => ({ hostId: dir.hostId, chat })),
    );
    const [newest] = matches;
    if (
      newest &&
      new Set(matches.map(({ hostId, chat }) => `${hostId}:${botGroupKey(chat.bot)}`)).size === 1
    ) {
      return { hostId: newest.hostId, target: newest.chat.target };
    }
  }

  for (const dir of directories) {
    if (dir.paPrimary) return { hostId: dir.hostId, target: dir.paPrimary.target };
  }

  if (complete) {
    const allOtherPrimaries = directories.flatMap((dir) =>
      dir.otherBots
        .filter(({ bot }) => bot.isPrimary)
        .map((chat) => ({ hostId: dir.hostId, bot: chat.bot, target: chat.target })),
    );
    const picked = pickPrimary(allOtherPrimaries);
    if (picked) return { hostId: picked.hostId, target: picked.target };
  }

  for (const dir of directories) {
    if (dir.paSecondary) return { hostId: dir.hostId, target: dir.paSecondary.target };
  }

  return null;
}

export async function findBotOnApi(
  api: Paseo,
  options: {
    preferredAgentId: string | null;
    reportToChatId?: string | null;
    excludeAgentId?: string | null;
    preferredBotMatch?: string | null;
    repoToken?: string | null;
    isActivePaseoBot?: ActivePaseoBotCheck;
  },
): Promise<BotTarget | null> {
  const parent = await readBotChat(api, options.preferredAgentId, options.excludeAgentId);
  if (parent) return parent.target;

  if (options.reportToChatId) {
    const reported = await readReportToBotChat(
      api,
      options.reportToChatId,
      options.excludeAgentId,
      options.isActivePaseoBot ?? defaultActivePaseoBotCheck(),
    );
    if (reported) return reported.target;
  }

  const dir = await collectHostDirectory(api, LOCAL_HOST_KEY, {
    excludeAgentId: options.excludeAgentId,
    preferredBotMatch: options.preferredBotMatch,
    repoToken: options.repoToken,
  });
  return selectBotFromDirectories([dir], {
    preferredBotMatch: options.preferredBotMatch,
    allHostsScanned: true,
  })?.target ?? null;
}

export async function deliverPromptToOwningBot(params: {
  paseo: Paseo;
  sourceAgentId?: string | null;
  cwd: string | null;
  parentAgentId: string | null;
  parentServerId: string | null;
  reportToChatId: string | null;
  preferredBotMatch: string | null;
  prompt: string;
  messageId: string;
  canSend?: () => Promise<boolean>;
  abortedMessage?: string;
  isActivePaseoBot?: ActivePaseoBotCheck;
}): Promise<{ botName: string; botAgentId: string }> {
  const preferredBotMatch = params.preferredBotMatch?.trim() || null;
  const repoToken = basenameToken(params.cwd);
  const excludeAgentId = params.sourceAgentId ?? null;
  const isActivePaseoBot = params.isActivePaseoBot ?? defaultActivePaseoBotCheck();

  const send = async (api: Pick<Paseo, "agents">, bot: BotTarget) => {
    if (params.canSend && !(await params.canSend())) {
      throw new Error(params.abortedMessage ?? "本次交办已取消");
    }
    await api.agents.ref(bot.agentId).send(params.prompt, {
      activeTurnBehavior: "queue",
      messageId: params.messageId,
    });
    return { botName: bot.botName, botAgentId: bot.agentId };
  };

  const directory = await params.paseo.hosts.list().catch(() => null);
  const selfServerId = directory?.self?.serverId ?? null;

  if (params.parentAgentId) {
    const parentIsRemote = Boolean(
      params.parentServerId && (!selfServerId || params.parentServerId !== selfServerId),
    );
    if (parentIsRemote) {
      const remote = await params.paseo.hosts.client(params.parentServerId!).catch(() => null);
      if (remote) {
        try {
          const parent = await readBotChat(remote, params.parentAgentId);
          if (parent) return await send(remote, parent.target);
        } finally {
          await remote.dispose().catch(() => {});
        }
      }
    } else {
      const parent = await readBotChat(params.paseo, params.parentAgentId, excludeAgentId);
      if (parent) return await send(params.paseo, parent.target);
    }
  }

  if (params.reportToChatId) {
    const reported = await readReportToBotChat(
      params.paseo,
      params.reportToChatId,
      excludeAgentId,
      isActivePaseoBot,
    );
    if (reported) return await send(params.paseo, reported.target);
  }

  const localDir = await collectHostDirectory(params.paseo, LOCAL_HOST_KEY, {
    excludeAgentId,
    preferredBotMatch,
    repoToken,
  });
  if (localDir.paMatch) return await send(params.paseo, localDir.paMatch.target);
  if (localDir.paPrimary && !preferredBotMatch && !repoToken) {
    return await send(params.paseo, localDir.paPrimary.target);
  }

  const remoteHosts = (directory?.hosts ?? []).filter(
    (h) => h.enabled && h.status === "online" && h.serverId && h.serverId !== selfServerId,
  );
  const directories: HostBotDirectory[] = [localDir];
  let allHostsScanned = directory !== null;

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
          preferredBotMatch,
          repoToken,
        }),
      );
    } finally {
      await remote.dispose().catch(() => {});
    }
  }

  const chosen = selectBotFromDirectories(directories, {
    preferredBotMatch,
    allHostsScanned,
  });
  if (!chosen) {
    throw new Error(
      preferredBotMatch ? `未找到归属 Bot（${preferredBotMatch}）` : "未找到归属 Bot",
    );
  }
  if (chosen.hostId === LOCAL_HOST_KEY) {
    return await send(params.paseo, chosen.target);
  }

  const remote = await params.paseo.hosts.client(chosen.hostId).catch(() => null);
  if (!remote) {
    throw new Error(
      preferredBotMatch ? `未找到归属 Bot（${preferredBotMatch}）` : "未找到归属 Bot",
    );
  }
  try {
    return await send(remote, chosen.target);
  } finally {
    await remote.dispose().catch(() => {});
  }
}
