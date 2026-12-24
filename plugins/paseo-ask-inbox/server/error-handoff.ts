import { statfs } from "node:fs/promises";
import { homedir } from "node:os";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  parseLastErrorMetadata,
} from "../shared/ask-card";
import {
  PARENT_AGENT_ID_LABEL_KEY,
  isHiddenHelperAgent,
  residentBot,
} from "../shared/bot-identity";
import {
  PARENT_SERVER_ID_LABEL_KEY,
  classifyBusinessProject,
  extractScheduleId,
  findMatchingProjectRule,
} from "../shared/project-classifier";
import {
  ERROR_RETRY_WARN_DISK_BYTES,
  LEGACY_ERROR_RETRY_METADATA_KEY,
  SMART_ROUTER_ERROR_RETRY_METADATA_KEY,
  formatDiskBytes,
  formatErrorRetryCategoryLabel,
  parseErrorRetrySummary,
} from "../shared/recovery-contract";
import { resolveFailureKind } from "../shared/rate-limit";
import { trimHistoryPreview, type HistoryLedgerRecord } from "../shared/history";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { HISTORY_METADATA_KEY } from "../shared/types";
import { deliverPromptToOwningBot, resolveReportToChatId } from "./bot-handoff";

type Paseo = PluginHandlerContext["paseo"];

function resolvePaseoHome(): string {
  return process.env.PASEO_HOME?.trim() || `${homedir()}/.paseo`;
}

function timeMs(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) || 0 : 0;
}

export async function checkFreeDiskBytes(targetPath?: string | null): Promise<number | null> {
  const candidates = [targetPath?.trim(), resolvePaseoHome(), homedir()].filter(
    (p): p is string => Boolean(p),
  );
  for (const path of candidates) {
    try {
      const info = await statfs(path);
      const avail = Number(info.bavail) * Number(info.bsize);
      if (Number.isFinite(avail) && avail >= 0) return avail;
    } catch {
      continue;
    }
  }
  return null;
}

interface UsageEntryLike {
  providerId?: string;
  sourceId?: string;
  status?: string;
  windows?: Array<{
    id?: string;
    label?: string;
    remainingPct?: number | null;
    usedPct?: number | null;
  }>;
  report?: {
    status?: string;
    windows?: Array<{
      id?: string;
      label?: string;
      remainingPct?: number | null;
      usedPct?: number | null;
    }>;
  };
}

async function listUsageSummaryLines(paseo: Paseo): Promise<string[]> {
  try {
    const providersApi = (
      paseo as unknown as { providers?: { listUsage?: (opts?: Record<string, unknown>) => Promise<unknown> } }
    ).providers;
    if (typeof providersApi?.listUsage !== "function") return [];
    const raw = await providersApi.listUsage({});
    const list: UsageEntryLike[] = Array.isArray(raw)
      ? (raw as UsageEntryLike[])
      : Array.isArray((raw as { providers?: unknown })?.providers)
        ? ((raw as { providers: UsageEntryLike[] }).providers)
        : Array.isArray((raw as { entries?: unknown })?.entries)
          ? ((raw as { entries: UsageEntryLike[] }).entries)
          : [];
    const lines: string[] = [];
    for (const entry of list) {
      const id = (entry?.sourceId ?? entry?.providerId ?? "").trim();
      if (!id || id === "smart-router") continue;
      const status = entry.report?.status ?? entry.status;
      if (status !== "available") continue;
      const rawWindows = entry.report?.windows ?? entry.windows ?? [];
      const windows = rawWindows
        .map((win) => {
          const rem =
            typeof win.remainingPct === "number" && Number.isFinite(win.remainingPct)
              ? Math.round(win.remainingPct)
              : typeof win.usedPct === "number" && Number.isFinite(win.usedPct)
                ? Math.round(100 - win.usedPct)
                : null;
          if (rem === null) return null;
          return `${win.label || win.id || "window"} 余 ${rem}%`;
        })
        .filter((s): s is string => Boolean(s));
      if (windows.length > 0) {
        lines.push(`- ${id}：${windows.join(" · ")}`);
      }
    }
    return lines;
  } catch {
    return [];
  }
}

export async function handoffErroredAgentToBot(
  input: {
    agentId: string;
    errorMessage: string;
    occurredAtIso?: string;
    turnId?: string | null;
    note?: string;
  },
  paseo: Paseo,
  deps?: {
    usageLines?: (p: Paseo) => Promise<string[]>;
    checkDiskFreeBytes?: (targetPath?: string | null) => Promise<number | null>;
    deliverToBot?: typeof deliverPromptToOwningBot;
    getConfig?: () => AskInboxConfig;
    getScheduleName?: (id: string) => Promise<string | undefined>;
    onHistoryRecorded?: (record: HistoryLedgerRecord) => unknown;
    now?: () => number;
  },
): Promise<{ ok: true; botServerId: string | null; botName: string; botAgentId: string }> {
  const handle = paseo.agents.ref(input.agentId);
  const snapshot = (await handle.refresh())?.agent;
  if (!snapshot) throw new Error("目标会话暂时不可用");
  if (snapshot.archivedAt || isHiddenHelperAgent(snapshot)) {
    throw new Error("此会话当前不支持交办切模");
  }
  if (residentBot(snapshot)) {
    throw new Error("Bot 会话本身不支持再次交办给 Bot");
  }
  if (snapshot.activeTurn || snapshot.status === "running" || snapshot.status === "initializing") {
    throw new Error("该会话正在运行中，无需交办切模");
  }

  const nowMs = deps?.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const [selfServerId, usageLines, freeBytes] = await Promise.all([
    paseo.hosts
      .list()
      .then((res) => res.self?.serverId ?? null)
      .catch(() => null),
    (deps?.usageLines ?? listUsageSummaryLines)(paseo).catch(() => [] as string[]),
    (deps?.checkDiskFreeBytes ?? checkFreeDiskBytes)(snapshot.cwd),
  ]);

  const labels = (snapshot.labels as Record<string, string> | null | undefined) ?? {};
  const title = (snapshot.title?.trim() || snapshot.id.slice(0, 8)).slice(0, 160);
  const model = snapshot.model ?? snapshot.runtimeInfo?.model ?? null;
  const storedErr = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
  const retrySummary = parseErrorRetrySummary(storedErr?.retrySummary);
  const failureKind = resolveFailureKind({
    explicit: storedErr?.failureKind,
    message: input.errorMessage,
    retrySummary,
  });
  const isRateLimit = failureKind === "rate_limit";

  const config = deps?.getConfig?.() ?? DEFAULT_ASK_INBOX_CONFIG;
  const lines = [
    isRateLimit
      ? "[额度受限切模交办] 以下会话触及模型配额上限（经收件箱一键交办），请结合当前模型路由策略与实时余量决定是否原地切换模型/引擎继续完成原任务，或给出等待与切换建议。"
      : "[执行出错切模交办] 以下会话执行失败（经收件箱一键交办），请结合当前模型路由策略与实时余量决定是否原地切换模型/引擎继续完成原任务，或给出排查处理方案。",
    "",
    `- 会话标题：${title}`,
    `- agentId：\`${snapshot.id}\``,
    `- 主机：${selfServerId ? `\`${selfServerId}\`` : "本机"}`,
    ...(snapshot.workspaceId ? [`- workspaceId：\`${snapshot.workspaceId}\``] : []),
    ...(snapshot.cwd ? [`- cwd：\`${snapshot.cwd}\``] : []),
    `- 当前配置：\`${snapshot.provider}\` / \`${model ?? "default"}\`${(snapshot as { currentModeId?: string | null }).currentModeId ? `（mode: \`${(snapshot as { currentModeId?: string | null }).currentModeId}\`）` : ""}`,
    `${isRateLimit ? "- 限额提示：" : "- 报错原文："}${input.errorMessage.trim().slice(0, 800)}`,
  ];
  const guidance = config.handoffGuidance.trim();
  if (guidance) {
    lines.push("", `附加指引：${guidance}`);
  }

  if (retrySummary) {
    lines.push(
      `- 自动重试摘要：${formatErrorRetryCategoryLabel(retrySummary.category)}，已自动重试 ${retrySummary.attempts}/${retrySummary.maxAttempts} 次（disposition: ${retrySummary.disposition}）`,
    );
    if (retrySummary.blockedTool) {
      lines.push(`- 拦截的高风险工具：\`${retrySummary.blockedTool}\``);
    }
    if (retrySummary.history.length > 0) {
      lines.push(
        "- 历次报错：",
        ...retrySummary.history.map(
          (entry) => `  - 第 ${entry.attempt} 轮（${entry.at}）：${entry.error}`,
        ),
      );
    }
  }

  if (freeBytes !== null && freeBytes < ERROR_RETRY_WARN_DISK_BYTES) {
    lines.push(`- 宿主机磁盘预警：目标路径所在分区仅剩 ${formatDiskBytes(freeBytes)} 可用空间`);
  }

  if (input.note?.trim()) {
    lines.push(`- 用户补充说明：${input.note.trim()}`);
  }

  if (usageLines.length > 0) {
    lines.push("", "当前主机实时配额快照：", ...usageLines);
  }

  lines.push(
    "",
    "如需原地切换并续跑（且本机已安装提供 `switch_agent_provider` 工具的智能路由插件），可直接调用 `switch_agent_provider`（显式传入 `agentId`、`provider`、`model`、`modeId`、`thinkingOptionId`、`prompt`，跨主机时传 `serverId`，切模续跑提示请要求先核对磁盘与已完成工具再继续、勿重复外部副作用）；如未安装该工具或因磁盘空间、环境故障需先处理或改派，请直接推进或给出精炼结论。",
  );

  const deliver = deps?.deliverToBot ?? deliverPromptToOwningBot;
  const ownerRule = findMatchingProjectRule({
    cwd: snapshot.cwd,
    agentTitle: title,
    rules: config.projectRules,
  });
  const reportToChatId = await resolveReportToChatId(paseo, snapshot);
  const handoff = await deliver({
    paseo,
    sourceAgentId: snapshot.id,
    cwd: snapshot.cwd ?? null,
    parentAgentId: labels[PARENT_AGENT_ID_LABEL_KEY] ?? null,
    parentServerId: labels[PARENT_SERVER_ID_LABEL_KEY] ?? null,
    reportToChatId,
    preferredBotMatch: ownerRule?.botMatch ?? null,
    prompt: lines.join("\n"),
    messageId: `ask-inbox:error-handoff:${snapshot.id}:${nowMs.toString(36)}`,
    canSend: async () => {
      const live = (await handle.refresh().catch(() => null))?.agent;
      if (!live || live.archivedAt || isHiddenHelperAgent(live) || residentBot(live)) return false;
      if (live.activeTurn || live.status === "running" || live.status === "initializing") return false;
      return true;
    },
    abortedMessage: "该会话状态已变化，无法交办切模",
  });

  const scheduleId = extractScheduleId(snapshot.labels);
  const historyTitle = (scheduleId && await deps?.getScheduleName?.(scheduleId)) || title;
  const project = classifyBusinessProject({
    cwd: snapshot.cwd,
    agentTitle: historyTitle,
    rules: config.projectRules,
    promptTitlePathMarkers: config.promptTitlePathMarkers,
  });
  const ackMs = Math.max(
    nowMs,
    Date.parse(input.occurredAtIso ?? "") || 0,
    timeMs(storedErr?.occurredAt),
    timeMs(snapshot.attentionTimestamp),
  );

  const responseText = `已交由 ${handoff.botName} 评估切模接管${input.note?.trim() ? `：${input.note.trim()}` : ""}`;
  const responsePreview = trimHistoryPreview(responseText);
  const askedPromptText = `${isRateLimit ? "**额度受限**" : "**执行出错**"}\n\n${input.errorMessage.trim()}`;
  const replyAtIso = input.occurredAtIso || storedErr?.occurredAt || nowIso;

  await handle.setMetadata({
    [SMART_ROUTER_ERROR_RETRY_METADATA_KEY]: null,
    [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
    [LAST_ERROR_METADATA_KEY]: null,
    [ERROR_ACK_AT_METADATA_KEY]: new Date(ackMs).toISOString(),
    [HISTORY_METADATA_KEY]: {
      kind: "error",
      failureKind,
      action: "delegated",
      handledAt: nowIso,
      replyAtIso,
      title: historyTitle.slice(0, 120),
      projectKey: project.key,
      projectLabel: project.label,
      isBot: false,
      scheduleId,
      summary: input.errorMessage.trim().slice(0, 140),
      responsePreview,
      responseText: responseText.slice(0, 4000),
      askedPromptText,
    },
  });

  await Promise.resolve(
    deps?.onHistoryRecorded?.({
      id: `${snapshot.id}:${nowMs}:delegated`,
      agentId: snapshot.id,
      workspaceId: snapshot.workspaceId ?? null,
      provider: snapshot.provider,
      kind: "error",
      failureKind,
      action: "delegated",
      handledAtMs: nowMs,
      replyAtIso,
      title: historyTitle.slice(0, 120),
      projectKey: project.key,
      projectLabel: project.label,
      summary: input.errorMessage.trim().slice(0, 140),
      responsePreview,
      responseText: responseText.slice(0, 16_000),
      contextText: "",
      askedPromptText,
      isBot: false,
      scheduleId,
    }),
  ).catch(() => {});

  return {
    ok: true,
    botServerId: handoff.botServerId,
    botName: handoff.botName,
    botAgentId: handoff.botAgentId,
  };
}
