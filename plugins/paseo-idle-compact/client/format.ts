import {
  normalizeEngine,
  type CacheStatus,
  type EngineKind,
  type IdleCompactConfig,
  type SessionKind,
  type TrackedSession,
} from "../shared/config";

export type PillTone =
  | "hot"
  | "warm"
  | "cold"
  | "running"
  | "scheduled"
  | "compacted"
  | "danger";

export interface PillPresentation {
  label: string;
  tooltip: string;
  tone: PillTone;
}

export interface LiveAgentPillFallback {
  readonly provider: string;
  readonly status: string;
  readonly background?: boolean;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
  readonly lastActivityAt?: string | null;
}

function parseIsoMs(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function engineDisplayName(engineOrProvider: string): string {
  const engine = normalizeEngine(engineOrProvider);
  switch (engine) {
    case "antigravity":
      return "Antigravity";
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "omp":
      return "OMP";
    case "pi":
      return "Pi";
    default:
      return engineOrProvider;
  }
}

export function formatTokensShort(tokens: number): string {
  if (tokens >= 1_000_000_000) {
    return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  }
  if (tokens >= 100_000_000) {
    return `${Math.round(tokens / 1_000_000)}M`;
  }
  if (tokens >= 10_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.max(0, Math.round(tokens)));
}

export function formatUsdEstimate(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  if (usd < 100) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(1)}`;
}

export function formatRemainingShort(dueAtMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.ceil((dueAtMs - nowMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  return `${Math.ceil(diffSec / 60)}m`;
}

export function formatRemainingDetailed(dueAtMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.round((dueAtMs - nowMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

export function formatElapsedShort(atMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h前`;
  return `${Math.floor(hours / 24)}d前`;
}

export function formatElapsedDetailed(atMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分钟前` : `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export function formatIdleDuration(atMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (diffSec < 60) return "<1m";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatDateShort(atMs: number): string {
  const date = new Date(atMs);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day}`;
}

export function formatDateTimeShort(atMs: number): string {
  const date = new Date(atMs);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const mins = String(date.getMinutes()).padStart(2, "0");
  return `${month}-${day} ${hours}:${mins}`;
}

export function formatDayLabel(dateKey: string): string {
  const parts = dateKey.split("-");
  return parts.length === 3 ? `${parts[1]}-${parts[2]}` : dateKey;
}

export function idleMinutesFor(provider: string, config: IdleCompactConfig): number | null {
  const engine = normalizeEngine(provider);
  switch (engine) {
    case "antigravity":
      return config.antigravityIdleMinutes;
    case "claude":
      return config.claudeIdleMinutes;
    case "codex":
      return config.codexIdleMinutes;
    case "omp":
      return config.ompIdleMinutes;
    case "pi":
      return config.piIdleMinutes;
    default:
      return null;
  }
}

export function inputRateForEngine(engine: EngineKind, config: IdleCompactConfig): number {
  switch (engine) {
    case "antigravity":
      return config.antigravityInputUsdPerMillion;
    case "claude":
      return config.claudeInputUsdPerMillion;
    case "codex":
      return config.codexInputUsdPerMillion;
    case "omp":
      return config.ompInputUsdPerMillion;
    case "pi":
      return config.piInputUsdPerMillion;
  }
}

export function sessionKindLabel(kind: SessionKind): string {
  switch (kind) {
    case "bot":
      return "Bot";
    case "scheduled":
      return "计划任务";
    case "task":
      return "普通任务";
  }
}

export interface CacheStatusView {
  headline: string;
  detail: string | null;
  tone: "ok" | "warn" | "muted";
}

function formatTurnComparison(cache: CacheStatus): string | null {
  if (
    cache.turnHitPercent === null ||
    cache.turnCallCount === null ||
    cache.turnCallCount <= 1
  ) {
    return null;
  }
  return `整轮汇总 ${cache.turnHitPercent}%（${cache.turnCallCount} 次调用）`;
}

export function describeCacheStatus(
  cache: CacheStatus | null | undefined,
  nowMs: number,
  isRunning = false,
): CacheStatusView | null {
  if (!cache || (cache.hitPercent === null && cache.lastCallAtMs === null)) {
    return isRunning
      ? { headline: "本轮执行中", detail: "等待本轮结束后刷新缓存命中率", tone: "ok" }
      : null;
  }

  const idlePart = isRunning
    ? "本轮执行中"
    : cache.lastCallAtMs !== null
      ? `已闲置 ${formatIdleDuration(cache.lastCallAtMs, nowMs)}`
      : null;
  const turnSummary = formatTurnComparison(cache);

  if (cache.kind === "ttl" && cache.expiresAtMs !== null && cache.ttlMinutes !== null) {
    const remMs = cache.expiresAtMs - nowMs;
    const hitPart = cache.hitPercent !== null ? `上轮入场命中 ${cache.hitPercent}%` : null;
    const detail = [hitPart, turnSummary, idlePart].filter(Boolean).join(" · ") || null;
    if (isRunning) {
      return {
        headline: hitPart ? `执行中 · ${hitPart}` : "本轮执行中",
        detail: [turnSummary, `${cache.ttlMinutes}m 确定性 TTL`].filter(Boolean).join(" · "),
        tone: "ok",
      };
    }
    if (remMs > 0) {
      return {
        headline: `缓存预计剩 ${formatRemainingShort(cache.expiresAtMs, nowMs)}（${cache.ttlMinutes}m TTL）`,
        detail,
        tone: remMs <= 10 * 60_000 ? "warn" : "ok",
      };
    }
    return {
      headline: `缓存已过期（超 ${cache.ttlMinutes}m TTL）`,
      detail,
      tone: "muted",
    };
  }

  const hitPart = cache.hitPercent !== null ? `上轮入场命中 ${cache.hitPercent}%` : null;
  const headline = [hitPart, idlePart].filter(Boolean).join(" · ");
  if (!headline) return null;

  if (cache.kind === "implicit") {
    const detail = [turnSummary, "隐式缓存无固定 TTL"]
      .filter(Boolean)
      .join(" · ");
    return {
      headline,
      detail,
      tone: isRunning
        ? "ok"
        : cache.hitPercent !== null && cache.hitPercent >= 50
          ? "ok"
          : "muted",
    };
  }

  return {
    headline,
    detail: turnSummary,
    tone: isRunning ? "ok" : "muted",
  };
}

export function describeAutoRule(
  entry: Pick<TrackedSession, "provider" | "sessionKind" | "autoOverride" | "autoEnabled">,
  config: IdleCompactConfig,
): string {
  const idleMinutes = idleMinutesFor(entry.provider, config);
  if (idleMinutes === null) {
    return "当前引擎暂不支持闲置压缩";
  }
  if (idleMinutes <= 0) {
    return `${engineDisplayName(entry.provider)} 闲置窗口为 0 分钟，仅观测缓存与手动 /compact`;
  }
  const threshold = formatTokensShort(config.tokenThreshold);
  const modeSuffix = config.dryRun ? "（演练）" : "";
  if (entry.autoEnabled) {
    const prefix =
      entry.autoOverride === "default" ? "Bot 默认开启" : "本会话已临时开启";
    return `${prefix} · 满 ${threshold} 闲置 ${idleMinutes} 分钟后压缩${modeSuffix}`;
  }
  if (entry.autoOverride === "off") {
    return "本会话已手动关闭，仅保留手动 /compact";
  }
  return `${sessionKindLabel(entry.sessionKind)}默认关闭，仅保留手动 /compact`;
}

function classifyIdleTone(
  cache: CacheStatus | null,
  lastCallAtMs: number | null,
  idleMinutes: number | null,
  nowMs: number,
): PillTone {
  const hitPercent = cache?.hitPercent ?? null;
  if (cache?.kind === "ttl" && cache.expiresAtMs !== null) {
    const remMs = cache.expiresAtMs - nowMs;
    if (remMs <= 0) return "cold";
    if (remMs <= 10 * 60_000) return "warm";
    if (hitPercent !== null && hitPercent < 50) return "warm";
    return "hot";
  }
  if (hitPercent === null || hitPercent < 50) {
    return "cold";
  }
  if (lastCallAtMs !== null) {
    const elapsedMin = (nowMs - lastCallAtMs) / 60_000;
    const refWindow = idleMinutes !== null && idleMinutes > 0 ? idleMinutes : 30;
    if (elapsedMin >= refWindow) return "cold";
    if (elapsedMin >= refWindow * 0.65 || hitPercent < 80) return "warm";
  } else if (hitPercent < 80) {
    return "warm";
  }
  return "hot";
}

function buildPillTooltip(
  entry: TrackedSession,
  config: IdleCompactConfig,
  nowMs: number,
  isRunning: boolean,
  lastCallAtMs: number | null,
): string {
  const parts: string[] = [];
  const cache = entry.cacheStatus;
  if (cache?.hitPercent !== null && cache?.hitPercent !== undefined) {
    const turnNote =
      cache.turnHitPercent !== null &&
      cache.turnCallCount !== null &&
      cache.turnCallCount > 1 &&
      cache.turnHitPercent !== cache.hitPercent
        ? `（整轮 ${cache.turnHitPercent}%）`
        : "";
    parts.push(`上轮入场命中 ${cache.hitPercent}%${turnNote}`);
  }

  if (isRunning) {
    parts.push("本轮运行中");
  } else if (cache?.kind === "ttl" && cache.expiresAtMs !== null && cache.ttlMinutes !== null) {
    const remMs = cache.expiresAtMs - nowMs;
    const idleText = lastCallAtMs !== null ? `，已闲置 ${formatIdleDuration(lastCallAtMs, nowMs)}` : "";
    if (remMs > 0) {
      parts.push(`缓存剩 ${formatRemainingShort(cache.expiresAtMs, nowMs)}${idleText}`);
    } else {
      parts.push(`缓存超 ${cache.ttlMinutes}m TTL${idleText}`);
    }
  } else if (lastCallAtMs !== null) {
    parts.push(`已闲置 ${formatIdleDuration(lastCallAtMs, nowMs)}`);
  }

  if (entry.usedTokens > 0) {
    parts.push(
      `上下文 ${formatTokensShort(entry.usedTokens)}/${formatTokensShort(config.tokenThreshold)}`,
    );
  }

  const idleMinutes = idleMinutesFor(entry.provider, config);
  if (entry.state === "scheduled" && entry.dueAtMs !== null && !isRunning) {
    parts.push(`约 ${formatRemainingShort(entry.dueAtMs, nowMs)} 后自动压缩`);
  } else if (entry.state === "compacted" && entry.compactedAtMs !== null && !isRunning) {
    parts.push(`上次压缩 ${formatElapsedShort(entry.compactedAtMs, nowMs)}`);
  } else if (entry.state === "failed") {
    parts.push(`压缩失败：${entry.reason ?? "未知错误"}`);
  } else if (idleMinutes === null || idleMinutes <= 0) {
    parts.push("仅观测缓存");
  } else if (entry.autoEnabled) {
    parts.push("自动压缩开");
  } else {
    parts.push("自动压缩关");
  }

  return parts.join(" · ") || "缓存与闲置压缩";
}

export function buildPillPresentation(
  entry: TrackedSession,
  config: IdleCompactConfig,
  nowMs: number,
  liveIsRunning?: boolean,
  liveFallbackActivityMs?: number | null,
): PillPresentation | null {
  if (!entry.provider.trim()) return null;

  const isRunning = liveIsRunning ?? entry.isRunning;
  const idleMinutes = idleMinutesFor(entry.provider, config);
  const hitPercent = entry.cacheStatus?.hitPercent ?? null;
  const lastCallAtMs =
    entry.cacheStatus?.lastCallAtMs ?? (entry.usedTokens > 0 ? entry.completedAtMs : null);

  if (
    !config.showPillBelowThreshold &&
    !isRunning &&
    entry.state !== "scheduled" &&
    entry.state !== "compacted" &&
    entry.state !== "failed" &&
    entry.state !== "dry_run" &&
    entry.usedTokens < config.tokenThreshold
  ) {
    return null;
  }

  const tooltip = buildPillTooltip(entry, config, nowMs, isRunning, lastCallAtMs);

  if (entry.state === "failed") {
    return { label: "压缩失败", tooltip, tone: "danger" };
  }
  if (entry.state === "compacted" && !isRunning) {
    return {
      label:
        entry.compactedAtMs !== null
          ? `已压 ${formatElapsedShort(entry.compactedAtMs, nowMs)}`
          : "已压缩",
      tooltip,
      tone: "compacted",
    };
  }
  if (isRunning) {
    return {
      label: hitPercent !== null ? `${hitPercent}% · 运行中` : "运行中",
      tooltip,
      tone: "running",
    };
  }
  if (entry.state === "scheduled" && entry.dueAtMs !== null) {
    const rem = formatRemainingShort(entry.dueAtMs, nowMs);
    return {
      label: hitPercent !== null ? `${hitPercent}% · 压${rem}` : `压缩 ${rem}`,
      tooltip,
      tone: "scheduled",
    };
  }
  if (entry.state === "dry_run") {
    return {
      label: hitPercent !== null ? `${hitPercent}% · 演练` : "演练",
      tooltip,
      tone: "warm",
    };
  }

  if (hitPercent === null && lastCallAtMs === null) {
    const fallbackIdleMs =
      entry.turnId !== null ? entry.completedAtMs : (liveFallbackActivityMs ?? null);
    if (fallbackIdleMs !== null) {
      const idleText = formatIdleDuration(fallbackIdleMs, nowMs);
      return {
        label: `-- · ${idleText}`,
        tooltip: buildPillTooltip(entry, config, nowMs, false, fallbackIdleMs),
        tone: "cold",
      };
    }
    return {
      label: "待首轮",
      tooltip: `${tooltip} · 完成首轮后记录缓存命中`,
      tone: "cold",
    };
  }

  const idleText = lastCallAtMs !== null ? formatIdleDuration(lastCallAtMs, nowMs) : null;
  const label =
    hitPercent !== null && idleText !== null
      ? `${hitPercent}% · ${idleText}`
      : idleText !== null
        ? `-- · ${idleText}`
        : `${hitPercent}%`;

  return {
    label,
    tooltip,
    tone: classifyIdleTone(entry.cacheStatus, lastCallAtMs, idleMinutes, nowMs),
  };
}

export function resolvePillPresentation(params: {
  entry: TrackedSession | null;
  liveAgent: LiveAgentPillFallback | null;
  config: IdleCompactConfig;
  nowMs: number;
}): PillPresentation | null {
  const { entry, liveAgent, config, nowMs } = params;
  const liveIsRunning = liveAgent ? liveAgent.status === "running" : undefined;
  const activityMs = liveAgent
    ? parseIsoMs(liveAgent.lastActivityAt) ?? parseIsoMs(liveAgent.updatedAt)
    : null;
  const createdMs = liveAgent ? parseIsoMs(liveAgent.createdAt) : null;
  const hasPriorLiveActivity =
    liveAgent !== null &&
    (liveAgent.status === "closed" ||
      (activityMs !== null && (createdMs === null || activityMs - createdMs > 2_000)));

  if (entry) {
    return buildPillPresentation(
      entry,
      config,
      nowMs,
      liveIsRunning,
      hasPriorLiveActivity ? activityMs : null,
    );
  }

  if (!liveAgent || liveAgent.background || !liveAgent.provider.trim()) {
    return null;
  }

  if (liveAgent.status === "running") {
    return {
      label: "运行中",
      tooltip: "本轮运行中 · 正在同步缓存状态",
      tone: "running",
    };
  }

  if (!config.showPillBelowThreshold) {
    return null;
  }

  const isSupportedEngine = normalizeEngine(liveAgent.provider) !== null;
  if (hasPriorLiveActivity && activityMs !== null) {
    return {
      label: `-- · ${formatIdleDuration(activityMs, nowMs)}`,
      tooltip: isSupportedEngine
        ? `已闲置 ${formatIdleDuration(activityMs, nowMs)} · 正在同步缓存状态，点击可查看或手动压缩`
        : `已闲置 ${formatIdleDuration(activityMs, nowMs)} · 正在同步缓存状态（仅只读观测）`,
      tone: "cold",
    };
  }

  return {
    label: "待首轮",
    tooltip: isSupportedEngine
      ? "新建会话 · 完成首轮后记录缓存命中，点击可预设自动压缩"
      : "新建会话 · 仅只读观测缓存",
    tone: "cold",
  };
}

export function formatPillLabel(
  entry: TrackedSession,
  config: IdleCompactConfig,
  nowMs: number,
  liveIsRunning?: boolean,
): string | null {
  return buildPillPresentation(entry, config, nowMs, liveIsRunning)?.label ?? null;
}

export function describeState(
  entry: TrackedSession,
  config: IdleCompactConfig,
  nowMs: number,
  liveIsRunning?: boolean,
): string {
  const isRunning = liveIsRunning ?? entry.isRunning;
  const lastCompactNote =
    entry.compactedAtMs !== null
      ? `（上次压缩：${formatElapsedDetailed(entry.compactedAtMs, nowMs)}）`
      : "";
  if (isRunning) {
    return `本轮执行中，完成后重新记录闲置时长${lastCompactNote}`;
  }
  if (entry.state === "scheduled" && entry.dueAtMs !== null) {
    return `闲置倒计时中，约 ${formatRemainingDetailed(entry.dueAtMs, nowMs)} 后自动 /compact${lastCompactNote}`;
  }
  if (entry.state === "compacted") {
    const when =
      entry.compactedAtMs !== null
        ? `${formatElapsedDetailed(entry.compactedAtMs, nowMs)}`
        : "近期";
    return entry.reason === "manual"
      ? `${when}手动执行了 /compact`
      : `${when}完成了自动闲置压缩`;
  }
  if (entry.state === "dry_run") {
    return `演练模式已命中，未发送 /compact${lastCompactNote}`;
  }
  if (entry.state === "failed") {
    return `压缩失败：${entry.reason ?? "未知错误"}${lastCompactNote}`;
  }
  if (entry.state === "skipped") {
    return `已跳过（${entry.reason ?? "条件变化"}）${lastCompactNote}`;
  }
  const idleMinutes = idleMinutesFor(entry.provider, config);
  if (idleMinutes !== null && idleMinutes <= 0) {
    return `仅监测缓存命中率与闲置时长，自动压缩已设为 0 分钟${lastCompactNote}`;
  }
  if (!entry.autoEnabled) {
    return entry.usedTokens >= config.tokenThreshold
      ? `已达阈值，当前未开启自动压缩${lastCompactNote}`
      : `仅监测缓存与进度，未开启自动压缩${lastCompactNote}`;
  }
  if (entry.usedTokens < config.tokenThreshold) {
    return `未达阈值（还差 ${formatTokensShort(config.tokenThreshold - entry.usedTokens)}）${lastCompactNote}`;
  }
  return `等待本轮完成后开始闲置计时${lastCompactNote}`;
}
