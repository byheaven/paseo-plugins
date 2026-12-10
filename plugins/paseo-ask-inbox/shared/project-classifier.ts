import type { ProjectGroupRule } from "./settings";
import {
  BOT_ID_METADATA_KEY,
  SCHEDULE_ID_LABEL_KEY,
  type ProjectClassification,
  type ReportBlock,
} from "./types";

const PERSONAL_ASSISTANT_PATH_FRAGMENT = "/plugin-data/personal-assistants/bots/";

export const PARENT_AGENT_ID_LABEL_KEY = "paseo.parent-agent-id";
export const PARENT_SERVER_ID_LABEL_KEY = "paseo.parent-server-id";

export interface ParentAgentLink {
  readonly parentAgentId: string;
  readonly parentServerId: string | null;
}

export interface SameWorkspaceChildCandidate {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}

export interface ClassifyProjectInput {
  cwd?: string | null;
  projectName?: string | null;
  workspaceTitle?: string | null;
  agentTitle?: string | null;
  botId?: string | null;
  promptText?: string | null;
  contentPreview?: string | null;
  rules?: readonly ProjectGroupRule[];
  promptTitlePathMarkers?: readonly string[];
}

function basenameOfPath(pathValue: string | null | undefined): string {
  if (!pathValue) return "";
  const cleaned = pathValue.replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1]?.trim() ?? "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeyword(haystack: string, keyword: string): boolean {
  const normalized = keyword.trim();
  if (!normalized || !haystack) return false;
  if (/^[a-z0-9]+$/i.test(normalized)) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(normalized)}(?![a-z0-9])`, "i");
    return re.test(haystack);
  }
  return haystack.toLowerCase().includes(normalized.toLowerCase());
}

function matchesPathFragment(cwd: string, fragment: string): boolean {
  const normalizedCwd = cwd.replace(/\\/g, "/").toLowerCase();
  const normalizedFragment = fragment.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!normalizedCwd || !normalizedFragment) return false;
  const idx = normalizedCwd.indexOf(normalizedFragment);
  if (idx < 0) return false;
  const after = normalizedCwd[idx + normalizedFragment.length];
  return after === undefined || after === "/";
}

export function isHiddenHelperAgent(agent: {
  background?: boolean;
  internal?: boolean;
  metadata?: Readonly<Record<string, unknown>> | null;
}): boolean {
  const botId = agent.metadata?.[BOT_ID_METADATA_KEY];
  const extractor = agent.metadata?.["personal-assistants.memory-extractor"];
  return (
    agent.internal === true ||
    Boolean(extractor) ||
    (agent.background === true && !(typeof botId === "string" && botId.trim()))
  );
}

export function extractBotId(input: {
  metadata?: Record<string, unknown> | null;
  cwd?: string | null;
}): string | null {
  const raw = input.metadata?.[BOT_ID_METADATA_KEY];
  if (typeof raw === "string" && raw.trim()) {
    return raw.trim();
  }
  const cwd = input.cwd ?? "";
  const markerIndex = cwd.indexOf(PERSONAL_ASSISTANT_PATH_FRAGMENT);
  if (markerIndex >= 0) {
    const rest = cwd.slice(markerIndex + PERSONAL_ASSISTANT_PATH_FRAGMENT.length);
    const botId = rest.split("/")[0]?.trim();
    return botId || "bot";
  }
  return null;
}

export function extractScheduleId(labels?: Record<string, string> | null): string | null {
  const value = labels?.[SCHEDULE_ID_LABEL_KEY];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function extractParentAgentLink(agent: {
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}): ParentAgentLink | null {
  const fromLabel = agent.labels?.[PARENT_AGENT_ID_LABEL_KEY];
  const parentAgentId =
    (typeof fromLabel === "string" && fromLabel.trim()) ||
    (typeof agent.parentAgentId === "string" && agent.parentAgentId.trim()) ||
    "";
  if (!parentAgentId) return null;
  const rawServer = agent.labels?.[PARENT_SERVER_ID_LABEL_KEY];
  const parentServerId =
    typeof rawServer === "string" && rawServer.trim() ? rawServer.trim() : null;
  return { parentAgentId, parentServerId };
}

export function isSameWorkspaceParentMatch(params: {
  readonly agentId: string;
  readonly workspaceId?: string | null;
  readonly hostServerId?: string | null;
  readonly parentLink: ParentAgentLink | null;
  readonly parentWorkspaceId?: string | null;
}): boolean {
  const { agentId, workspaceId, hostServerId, parentLink, parentWorkspaceId } = params;
  if (!parentLink || !workspaceId || !parentWorkspaceId) return false;
  if (parentLink.parentAgentId === agentId) return false;
  if (parentLink.parentServerId && parentLink.parentServerId !== hostServerId) {
    return false;
  }
  return parentWorkspaceId === workspaceId;
}

export async function resolveSameWorkspaceChild(params: {
  readonly agent: SameWorkspaceChildCandidate;
  readonly hostServerId: string | null | (() => Promise<string | null>);
  readonly knownWorkspaceByAgentId?: Map<string, string | null>;
  readonly lookupParentWorkspaceId: (parentAgentId: string) => Promise<string | null>;
}): Promise<boolean> {
  const { agent, knownWorkspaceByAgentId, lookupParentWorkspaceId } = params;
  const workspaceId =
    typeof agent.workspaceId === "string" && agent.workspaceId.trim()
      ? agent.workspaceId.trim()
      : null;
  if (!workspaceId) return false;
  const parentLink = extractParentAgentLink(agent);
  if (!parentLink || parentLink.parentAgentId === agent.id) return false;

  let resolvedHostServerId: string | null = null;
  if (parentLink.parentServerId) {
    resolvedHostServerId =
      typeof params.hostServerId === "function"
        ? await params.hostServerId().catch(() => null)
        : params.hostServerId;
    if (!resolvedHostServerId || parentLink.parentServerId !== resolvedHostServerId) {
      return false;
    }
  }

  let parentWorkspaceId: string | null;
  if (knownWorkspaceByAgentId?.has(parentLink.parentAgentId)) {
    parentWorkspaceId = knownWorkspaceByAgentId.get(parentLink.parentAgentId) ?? null;
  } else {
    parentWorkspaceId = await lookupParentWorkspaceId(parentLink.parentAgentId).catch(() => null);
    knownWorkspaceByAgentId?.set(parentLink.parentAgentId, parentWorkspaceId);
  }

  return isSameWorkspaceParentMatch({
    agentId: agent.id,
    workspaceId,
    hostServerId: resolvedHostServerId,
    parentLink,
    parentWorkspaceId,
  });
}

export function isTruncatedPromptTitle(
  title: string | null | undefined,
  extraPathMarkers?: readonly string[],
): boolean {
  if (!title) return true;
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (/^(?:Read and follow|Follow)\s+\//i.test(trimmed)) return true;
  if (extraPathMarkers && extraPathMarkers.length > 0) {
    const lower = trimmed.toLowerCase();
    return extraPathMarkers.some((marker) => {
      const m = marker.trim().toLowerCase();
      return m.length > 0 && lower.includes(m);
    });
  }
  return false;
}

export function resolveScheduledDisplayTitle(input: {
  rawTitle: string;
  scheduleName?: string | null;
  blocks?: readonly ReportBlock[];
  promptTitlePathMarkers?: readonly string[];
}): string {
  const fromSchedule = input.scheduleName?.trim();
  if (fromSchedule) {
    return fromSchedule;
  }
  if (!isTruncatedPromptTitle(input.rawTitle, input.promptTitlePathMarkers)) {
    return input.rawTitle;
  }
  const firstHeading = input.blocks?.find((blk) => blk.kind === "heading")?.quoteText?.trim();
  if (firstHeading && firstHeading.length <= 64) {
    return firstHeading;
  }
  return input.rawTitle;
}

export function findMatchingProjectRule(input: ClassifyProjectInput): ProjectGroupRule | null {
  const rules = input.rules;
  if (!rules || rules.length === 0) return null;

  const cwd = (input.cwd ?? "").trim();
  const projectName = (input.projectName ?? "").trim();
  const workspaceTitle = (input.workspaceTitle ?? "").trim();
  const agentTitle = (input.agentTitle ?? "").trim();
  const promptText = (input.promptText ?? "").trim();
  const contentPreview = (input.contentPreview ?? "").slice(0, 400).trim();
  const identityText = `${agentTitle} ${workspaceTitle} ${promptText}`.trim();
  const signalText = isTruncatedPromptTitle(agentTitle, input.promptTitlePathMarkers)
    ? `${identityText} ${contentPreview}`.trim()
    : identityText;
  const pathBase = basenameOfPath(cwd);
  const repoToken = (projectName || pathBase).toLowerCase();

  for (const rule of rules) {
    if (rule.matchPrimaryBot && input.botId === "primary") {
      return rule;
    }
    if (
      repoToken &&
      rule.repoNames.some((name) => name.trim().toLowerCase() === repoToken)
    ) {
      return rule;
    }
    if (cwd && rule.pathFragments.some((frag) => matchesPathFragment(cwd, frag))) {
      return rule;
    }
    if (rule.keywords.some((kw) => matchesKeyword(signalText, kw))) {
      return rule;
    }
  }

  return null;
}

export function classifyBusinessProject(input: ClassifyProjectInput): ProjectClassification {
  const matchedRule = findMatchingProjectRule(input);
  if (matchedRule) {
    return {
      key: matchedRule.key,
      label: matchedRule.label,
      order: matchedRule.order,
    };
  }

  const cwd = (input.cwd ?? "").trim();
  const projectName = (input.projectName ?? "").trim();
  const workspaceTitle = (input.workspaceTitle ?? "").trim();
  const agentTitle = (input.agentTitle ?? "").trim();
  const pathBase = basenameOfPath(cwd);

  if (input.botId) {
    const botLabel = agentTitle || (input.botId === "primary" ? "Primary Bot" : "Bot");
    return {
      key: `bot:${input.botId}`,
      label: botLabel,
      order: 45,
    };
  }

  const fallbackLabel = projectName || pathBase || workspaceTitle || "其他";
  return {
    key: `repo:${fallbackLabel.toLowerCase()}`,
    label: fallbackLabel,
    order: 100,
  };
}
