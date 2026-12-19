// Shared by two plugins: edit common/server/bot-handoff.ts, then run `node scripts/sync-common.mjs`.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  botDisplayName,
  botGroupKey,
  isHiddenHelperAgent,
  pickPrimary,
  residentBot,
  type BotIdentity,
} from "../shared/bot-identity";

type Paseo = PluginHandlerContext["paseo"];
type AgentEntry = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number];

const MAX_PAGES = 5;

export interface BotTarget {
  agentId: string;
  botName: string;
}

interface BotChat {
  readonly agent: AgentEntry["agent"];
  readonly bot: BotIdentity;
  readonly target: BotTarget;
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

function asBotChat({ agent, project }: Pick<AgentEntry, "agent"> & Partial<AgentEntry>): BotChat | null {
  if (agent.archivedAt || isHiddenHelperAgent(agent)) return null;
  const bot = residentBot(agent);
  if (!bot) return null;
  const botName = botDisplayName(bot, {
    agentTitle: agent.title,
    workspaceTitle: project?.workspaceName,
  });
  return { agent, bot, target: { agentId: agent.id, botName } };
}

async function readBotChat(api: Paseo, agentId: string | null | undefined): Promise<BotChat | null> {
  if (!agentId) return null;
  const refreshed = await api.agents.ref(agentId).refresh().catch(() => null);
  return refreshed?.agent?.id === agentId
    ? asBotChat({ agent: refreshed.agent, project: refreshed.project ?? undefined })
    : null;
}

export async function findBotOnApi(
  api: Paseo,
  options: {
    preferredAgentId: string | null;
    reportToChatId?: string | null;
    preferredBotMatch?: string | null;
    repoToken?: string | null;
  },
): Promise<BotTarget | null> {
  const named = (await readBotChat(api, options.preferredAgentId)) ??
    (await readBotChat(api, options.reportToChatId));
  if (named) return named.target;

  const preferredMatch = options.preferredBotMatch?.trim() || "";
  const repoToken = options.repoToken?.trim().toLowerCase() || "";
  const otherBots: BotChat[] = [];
  let primaryBot: BotTarget | null = null;
  let fallbackSecondaryBot: BotTarget | null = null;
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
      const chat = asBotChat(entry);
      if (!chat) continue;
      const { agent, bot, target } = chat;
      if (bot.source !== "personal-assistants") {
        otherBots.push(chat);
        continue;
      }
      if (bot.isPrimary) {
        if (!preferredMatch && !repoToken) return target;
        primaryBot ??= target;
        continue;
      }
      const matchesOwner = preferredMatch
        ? contains(agent.title, preferredMatch) || contains(agent.cwd, preferredMatch)
        : repoToken && agent.title?.trim().toLowerCase() === repoToken;
      if (matchesOwner) return target;
      fallbackSecondaryBot ??= target;
    }
    if (!page.pageInfo?.hasMore) sawWholeDirectory = true;
    if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
    cursor = page.pageInfo.nextCursor;
  }

  // These bots have no ownership hints, so a guess or an unseen second match must not receive work.
  if (sawWholeDirectory) {
    const matches = preferredMatch
      ? otherBots.filter(({ target }) => contains(target.botName, preferredMatch))
      : [];
    const [newest] = matches;
    if (newest && new Set(matches.map(({ bot }) => botGroupKey(bot))).size === 1) return newest.target;
    primaryBot ??= pickPrimary(otherBots)?.target ?? null;
  }

  return primaryBot ?? fallbackSecondaryBot;
}

export async function deliverPromptToOwningBot(params: {
  paseo: Paseo;
  cwd: string | null;
  parentAgentId: string | null;
  parentServerId: string | null;
  reportToChatId: string | null;
  preferredBotMatch: string | null;
  prompt: string;
  messageId: string;
  canSend?: () => Promise<boolean>;
  abortedMessage?: string;
}): Promise<{ botName: string; botAgentId: string }> {
  const preferredBotMatch = params.preferredBotMatch?.trim() || null;
  const hints = { preferredBotMatch, repoToken: basenameToken(params.cwd) };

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

  const sendOnRemote = async (serverId: string) => {
    const remote = await params.paseo.hosts.client(serverId).catch(() => null);
    if (!remote) return null;
    try {
      const found = await findBotOnApi(remote as unknown as Paseo, {
        preferredAgentId: params.parentAgentId,
        ...hints,
      });
      return found ? await send(remote, found) : null;
    } finally {
      await remote.dispose().catch(() => {});
    }
  };

  const directory = await params.paseo.hosts.list().catch(() => null);
  const selfServerId = directory?.self?.serverId ?? null;

  if (params.parentServerId && selfServerId && params.parentServerId !== selfServerId) {
    const sent = await sendOnRemote(params.parentServerId);
    if (sent) return sent;
  }

  const localFound = await findBotOnApi(params.paseo, {
    preferredAgentId:
      !params.parentServerId || params.parentServerId === selfServerId
        ? params.parentAgentId
        : null,
    reportToChatId: params.reportToChatId,
    ...hints,
  });
  if (localFound) return send(params.paseo, localFound);

  const remoteHosts = (directory?.hosts ?? []).filter(
    (h) => h.enabled && h.status === "online" && h.serverId && h.serverId !== selfServerId,
  );
  for (const host of remoteHosts) {
    const sent = await sendOnRemote(host.serverId!);
    if (sent) return sent;
  }

  throw new Error(
    preferredBotMatch ? `未找到归属 Bot（${preferredBotMatch}）` : "未找到归属 Bot",
  );
}
