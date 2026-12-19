import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { extractBotId, isHiddenHelperAgent, findMatchingProjectRule } from "../shared/project-classifier";
import type { ProjectGroupRule } from "../shared/settings";

type Paseo = PluginHandlerContext["paseo"];

export interface BotTarget {
  agentId: string;
  botName: string;
}

function basenameToken(cwd: string | null | undefined): string {
  if (!cwd) return "";
  const cleaned = cwd.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").trim().toLowerCase();
}

function matchesBotHint(
  agent: { readonly title?: string | null; readonly cwd?: string | null },
  hint: string,
): boolean {
  const normalized = hint.trim().toLowerCase();
  if (!normalized) return false;
  const title = (agent.title ?? "").trim().toLowerCase();
  const cwd = (agent.cwd ?? "").trim().toLowerCase();
  return title.includes(normalized) || cwd.includes(normalized);
}

export async function findBotOnApi(
  api: Paseo,
  options: {
    preferredAgentId: string | null;
    preferredBotMatch?: string | null;
    repoToken?: string | null;
  },
): Promise<BotTarget | null> {
  if (options.preferredAgentId) {
    const refreshed = await api.agents.ref(options.preferredAgentId).refresh().catch(() => null);
    const parent = refreshed?.agent;
    if (parent && !parent.archivedAt && !isHiddenHelperAgent(parent)) {
      const botId = extractBotId(parent);
      if (botId !== null) {
        const botName = parent.title?.trim() || (botId === "primary" ? "Primary Bot" : "Bot");
        return { agentId: parent.id, botName };
      }
    }
  }

  const preferredMatch = options.preferredBotMatch?.trim() || "";
  const repoToken = options.repoToken?.trim().toLowerCase() || "";
  let primaryBot: BotTarget | null = null;
  let fallbackSecondaryBot: BotTarget | null = null;
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const page = await api.agents.list({
      includeBackground: true,
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    }).catch(() => null);
    if (!page) break;

    for (const { agent } of page.entries) {
      if (agent.archivedAt || isHiddenHelperAgent(agent)) continue;
      const botId = extractBotId(agent);
      if (botId === null) continue;
      const title = agent.title?.trim() || "";
      const target = {
        agentId: agent.id,
        botName: title || (botId === "primary" ? "Primary Bot" : "Bot"),
      };
      if (botId === "primary") {
        if (!preferredMatch && !repoToken) return target;
        primaryBot ??= target;
        continue;
      }
      const matchesOwner = preferredMatch
        ? matchesBotHint(agent, preferredMatch)
        : repoToken && title.toLowerCase() === repoToken;
      if (matchesOwner) return target;
      fallbackSecondaryBot ??= target;
    }
    if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
    cursor = page.pageInfo.nextCursor;
  }

  return primaryBot ?? fallbackSecondaryBot;
}

export async function deliverPromptToOwningBot(params: {
  paseo: Paseo;
  cwd: string | null;
  title: string;
  parentAgentId: string | null;
  parentServerId: string | null;
  prompt: string;
  messageId: string;
  projectRules?: readonly ProjectGroupRule[];
  canSend?: () => Promise<boolean>;
  abortedMessage?: string;
}): Promise<{ botName: string; botAgentId: string }> {
  const matchedRule = findMatchingProjectRule({
    cwd: params.cwd,
    agentTitle: params.title,
    rules: params.projectRules,
  });
  const preferredBotMatch = matchedRule?.botMatch?.trim() || null;
  const repoToken = basenameToken(params.cwd);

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

  if (params.parentServerId && selfServerId && params.parentServerId !== selfServerId) {
    const remote = await params.paseo.hosts.client(params.parentServerId).catch(() => null);
    if (remote) {
      try {
        const found = await findBotOnApi(remote as unknown as Paseo, {
          preferredAgentId: params.parentAgentId,
          preferredBotMatch,
          repoToken,
        });
        if (found) {
          return await send(remote, found);
        }
      } finally {
        await remote.dispose().catch(() => {});
      }
    }
  }

  const localFound = await findBotOnApi(params.paseo, {
    preferredAgentId:
      !params.parentServerId || params.parentServerId === selfServerId
        ? params.parentAgentId
        : null,
    preferredBotMatch,
    repoToken,
  });
  if (localFound) {
    return await send(params.paseo, localFound);
  }

  const remoteHosts = (directory?.hosts ?? []).filter(
    (h) => h.enabled && h.status === "online" && h.serverId && h.serverId !== selfServerId,
  );
  for (const host of remoteHosts) {
    const remote = await params.paseo.hosts.client(host.serverId!).catch(() => null);
    if (!remote) continue;
    try {
      const found = await findBotOnApi(remote as unknown as Paseo, {
        preferredAgentId: params.parentAgentId,
        preferredBotMatch,
        repoToken,
      });
      if (found) {
        return await send(remote, found);
      }
    } finally {
      await remote.dispose().catch(() => {});
    }
  }

  throw new Error(
    preferredBotMatch ? `未找到归属 Bot（${preferredBotMatch}）` : "未找到归属 Bot",
  );
}
