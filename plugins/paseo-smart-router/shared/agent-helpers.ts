import { BOT_ID_METADATA_KEY } from "./route-metadata";
import type { BotMatchRule } from "./settings";

const PERSONAL_ASSISTANT_PATH_FRAGMENT = "/plugin-data/personal-assistants/bots/";

export const PARENT_AGENT_ID_LABEL_KEY = "paseo.parent-agent-id";
export const PARENT_SERVER_ID_LABEL_KEY = "paseo.parent-server-id";

export interface PermissionMcpIdentity {
  server?: string | null;
  tool?: string | null;
}

export function formatMcpIdentity(mcp: PermissionMcpIdentity | null | undefined): string {
  const server = typeof mcp?.server === "string" ? mcp.server.trim() : "";
  const tool = typeof mcp?.tool === "string" ? mcp.tool.trim() : "";
  if (server && tool) return `${server}/${tool}`;
  return tool || server;
}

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

export async function resolveSameWorkspaceChild(params: {
  readonly agent: SameWorkspaceChildCandidate;
  readonly hostServerId: string | null | (() => Promise<string | null>);
  readonly lookupParentWorkspaceId: (parentAgentId: string) => Promise<string | null>;
}): Promise<boolean> {
  const { agent, lookupParentWorkspaceId } = params;
  const workspaceId =
    typeof agent.workspaceId === "string" && agent.workspaceId.trim()
      ? agent.workspaceId.trim()
      : null;
  if (!workspaceId) return false;
  const parentLink = extractParentAgentLink(agent);
  if (!parentLink || parentLink.parentAgentId === agent.id) return false;

  if (parentLink.parentServerId) {
    const resolvedHostServerId =
      typeof params.hostServerId === "function"
        ? await params.hostServerId().catch(() => null)
        : params.hostServerId;
    if (!resolvedHostServerId || parentLink.parentServerId !== resolvedHostServerId) {
      return false;
    }
  }

  const parentWorkspaceId = await lookupParentWorkspaceId(parentLink.parentAgentId).catch(() => null);
  return Boolean(parentWorkspaceId && parentWorkspaceId === workspaceId);
}

export function findMatchingBotRule(input: {
  cwd?: string | null;
  agentTitle?: string | null;
  botId?: string | null;
  rules?: readonly BotMatchRule[];
}): BotMatchRule | null {
  const rules = input.rules;
  if (!rules || rules.length === 0) return null;

  const cwd = (input.cwd ?? "").trim();
  const agentTitle = (input.agentTitle ?? "").trim();
  const repoToken = basenameOfPath(cwd).toLowerCase();

  for (const rule of rules) {
    if (rule.matchPrimaryBot && input.botId === "primary") {
      return rule;
    }
    if (repoToken && rule.repoNames.some((name) => name.trim().toLowerCase() === repoToken)) {
      return rule;
    }
    if (cwd && rule.pathFragments.some((frag) => matchesPathFragment(cwd, frag))) {
      return rule;
    }
    if (agentTitle && rule.keywords.some((kw) => matchesKeyword(agentTitle, kw))) {
      return rule;
    }
  }
  return null;
}
