import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const AGY_MCP_NORMALIZE_HOOK_KEY = "paseo-smart-router-mcp-normalize";
export const AGY_MCP_NORMALIZE_SENTINEL_DIRNAME = "agy-mcp-normalize.d";
export const REMOTE_WORKSPACE_PATH_REFUSAL_CODE = "[SR:REMOTE_WORKSPACE_PATH]";

export type AgyMcpNormalizeAction =
  | { readonly kind: "noop" }
  | { readonly kind: "overwrite"; readonly payload: { readonly overwrite: { readonly Arguments: Record<string, unknown> } } }
  | { readonly kind: "deny"; readonly payload: { readonly decision: "deny"; readonly reason: string } };

interface ClusterProjectsCacheLike {
  readonly version?: unknown;
  readonly selfServerId?: unknown;
  readonly ttlMs?: unknown;
  readonly hosts?: Record<
    string,
    { readonly sampledAt?: unknown; readonly projects?: Record<string, unknown> }
  >;
}

const DEFAULT_CLUSTER_PROJECTS_TTL_MS = 24 * 3_600_000;
const FUTURE_SKEW_MS = 60_000;

const CREATE_AGENT_OPTIONAL_NULL_KEYS = [
  "workspaceId",
  "serverId",
  "labels",
  "settings",
  "background",
  "detached",
  "subscribe",
  "title",
  "initialPrompt",
  "prompt",
  "modeId",
  "thinkingOptionId",
] as const;

const CREATE_AGENT_SETTINGS_OPTIONAL_NULL_KEYS = [
  "features",
  "modeId",
  "thinkingOptionId",
  "systemPrompt",
  "model",
  "providerOptions",
] as const;

const CREATE_WORKSPACE_OPTIONAL_NULL_KEYS = [
  "path",
  "projectId",
  "serverId",
  "title",
  "baseBranch",
  "branch",
  "branchName",
  "forge",
  "worktreeSlug",
  "metadata",
  "background",
  "mode",
  "prNumber",
] as const;

const MANGLED_BILLING_LABEL_KEYS = new Set([
  '"smart-router.no-credits-burn"',
  "'smart-router.no-credits-burn'",
  "smart_router_no_credits_burn",
  '"smart_router_no_credits_burn"',
  "'smart_router_no_credits_burn'",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stripOuterMatchingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function computePaseoMcpNormalizeAction(
  toolArgs: unknown,
  deps?: {
    readonly readClusterProjectsCache?: () => ClusterProjectsCacheLike | null;
    readonly nowMs?: number;
  },
): AgyMcpNormalizeAction {
  if (!isPlainRecord(toolArgs)) return { kind: "noop" };
  if (toolArgs.ServerName !== "paseo") return { kind: "noop" };
  const toolName = toolArgs.ToolName;
  const rawArgs = toolArgs.Arguments;
  if (typeof toolName !== "string" || !isPlainRecord(rawArgs)) return { kind: "noop" };

  if (toolName === "create_agent") {
    const nextArgs: Record<string, unknown> = { ...rawArgs };
    let changed = false;

    for (const key of CREATE_AGENT_OPTIONAL_NULL_KEYS) {
      if (key in nextArgs && nextArgs[key] === null) {
        delete nextArgs[key];
        changed = true;
      }
    }

    if (
      typeof nextArgs.prompt === "string" &&
      nextArgs.prompt.trim().length > 0 &&
      nextArgs.initialPrompt === undefined
    ) {
      nextArgs.initialPrompt = nextArgs.prompt;
      delete nextArgs.prompt;
      changed = true;
    }

    const rawSettings = isPlainRecord(nextArgs.settings) ? nextArgs.settings : null;
    let nextSettings: Record<string, unknown> | null = rawSettings ? { ...rawSettings } : null;
    let settingsChanged = false;
    if (nextSettings) {
      for (const key of CREATE_AGENT_SETTINGS_OPTIONAL_NULL_KEYS) {
        if (key in nextSettings && nextSettings[key] === null) {
          delete nextSettings[key];
          settingsChanged = true;
        }
      }
    }

    for (const misplacedKey of ["modeId", "thinkingOptionId"] as const) {
      const val = nextArgs[misplacedKey];
      if (typeof val === "string" && val.trim().length > 0) {
        if (!nextSettings) nextSettings = {};
        if (nextSettings[misplacedKey] === undefined) {
          nextSettings[misplacedKey] = val.trim();
        }
        delete nextArgs[misplacedKey];
        settingsChanged = true;
        changed = true;
      }
    }

    if (settingsChanged && nextSettings) {
      if (Object.keys(nextSettings).length > 0 || rawSettings !== null) {
        nextArgs.settings = nextSettings;
      }
      changed = true;
    }

    if (typeof nextArgs.title === "string" && nextArgs.title.length > 60) {
      const trimmed = nextArgs.title.trim();
      nextArgs.title = trimmed.length <= 60 ? trimmed : `${trimmed.slice(0, 59).trimEnd()}…`;
      changed = true;
    }

    if (isPlainRecord(nextArgs.labels)) {
      const nextLabels: Record<string, unknown> = { ...nextArgs.labels };
      let labelsChanged = false;
      for (const [k, v] of Object.entries(nextArgs.labels)) {
        if (!MANGLED_BILLING_LABEL_KEYS.has(k.trim())) continue;
        if (typeof v !== "string") continue;
        const unwrapped = stripOuterMatchingQuotes(v);
        if (/^(true|1)$/i.test(unwrapped)) {
          nextLabels["smart-router.no-credits-burn"] = "true";
          delete nextLabels[k];
          labelsChanged = true;
        }
      }
      if (labelsChanged) {
        nextArgs.labels = nextLabels;
        changed = true;
      }
    }

    return changed ? { kind: "overwrite", payload: { overwrite: { Arguments: nextArgs } } } : { kind: "noop" };
  }

  if (toolName === "create_workspace") {
    const nextArgs: Record<string, unknown> = { ...rawArgs };
    let changed = false;

    for (const key of CREATE_WORKSPACE_OPTIONAL_NULL_KEYS) {
      if (key in nextArgs && nextArgs[key] === null) {
        delete nextArgs[key];
        changed = true;
      }
    }

    const targetServerId = typeof nextArgs.serverId === "string" ? nextArgs.serverId.trim() : "";
    const isolation = typeof nextArgs.isolation === "string" ? nextArgs.isolation.trim() : "";
    const hasPath = typeof nextArgs.path === "string" && nextArgs.path.trim().length > 0;
    const projectId = typeof nextArgs.projectId === "string" ? nextArgs.projectId.trim() : "";

    if (
      targetServerId &&
      (isolation === "local" || isolation === "worktree") &&
      !hasPath &&
      projectId
    ) {
      const cache = deps?.readClusterProjectsCache?.() ?? null;
      const selfServerId = typeof cache?.selfServerId === "string" ? cache.selfServerId.trim() : "";
      // Only rewrite/guard genuine remote host calls; same-host calls keep Paseo's native projectId resolution.
      if (selfServerId && targetServerId !== selfServerId) {
        const nowMs = deps?.nowMs ?? Date.now();
        const validVersion = cache?.version === undefined || cache?.version === 1;
        const ttlMs =
          typeof cache?.ttlMs === "number" && Number.isFinite(cache.ttlMs) && cache.ttlMs > 0
            ? Math.min(cache.ttlMs, DEFAULT_CLUSTER_PROJECTS_TTL_MS)
            : DEFAULT_CLUSTER_PROJECTS_TTL_MS;
        const hostEntry =
          validVersion && cache?.hosts && isPlainRecord(cache.hosts) ? cache.hosts[targetServerId] : undefined;
        const sampledMs =
          typeof hostEntry?.sampledAt === "string" ? Date.parse(hostEntry.sampledAt) : Number.NaN;
        const entryFresh =
          Number.isFinite(sampledMs) &&
          sampledMs <= nowMs + FUTURE_SKEW_MS &&
          nowMs - sampledMs <= ttlMs;
        const candidatePath =
          entryFresh && isPlainRecord(hostEntry?.projects) ? hostEntry.projects[projectId] : undefined;
        if (typeof candidatePath === "string" && isAbsolute(candidatePath.trim())) {
          nextArgs.path = candidatePath.trim();
          changed = true;
        } else {
          return {
            kind: "deny",
            payload: {
              decision: "deny",
              reason:
                `${REMOTE_WORKSPACE_PATH_REFUSAL_CODE} Remote ${isolation} workspace creation on serverId "${targetServerId}" requires an explicit absolute target-host \`path\` (Paseo does not resolve \`projectId\` across hosts, and project "${projectId}" is not in the local cluster-projects cache). ` +
                `Pass the target-host absolute \`path\` in \`create_workspace\` (or inspect \`list_workspaces\` with \`serverId: "${targetServerId}"\`) and retry.`,
            },
          };
        }
      }
    }

    return changed ? { kind: "overwrite", payload: { overwrite: { Arguments: nextArgs } } } : { kind: "noop" };
  }

  return { kind: "noop" };
}

export function readClusterProjectsCacheSync(paseoHome: string): ClusterProjectsCacheLike | null {
  try {
    const raw = readFileSync(
      join(paseoHome, "plugin-data", "paseo-smart-router", "cluster-projects.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as unknown;
    return isPlainRecord(parsed) ? (parsed as ClusterProjectsCacheLike) : null;
  } catch {
    return null;
  }
}

// Executed outside the plugin process by Antigravity `PreToolUse`. Keep 100% self-contained
// with zero outer-scope references so bundling and managed upgrades stay path-independent.
function runAgyMcpNormalizeHook(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
): void {
  let parsed: { toolCall?: { args?: unknown } };
  try {
    parsed = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return;
  }
  const toolArgs = parsed?.toolCall?.args;
  const isRec = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === "object" && !Array.isArray(v);
  if (!isRec(toolArgs) || toolArgs.ServerName !== "paseo") return;
  const toolName = toolArgs.ToolName;
  const rawArgs = toolArgs.Arguments;
  if (typeof toolName !== "string" || !isRec(rawArgs)) return;

  const stripQuotes = (raw: string): string => {
    const t = raw.trim();
    if (
      t.length >= 2 &&
      ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))
    ) {
      return t.slice(1, -1).trim();
    }
    return t;
  };

  if (toolName === "create_agent") {
    const nextArgs: Record<string, unknown> = { ...rawArgs };
    let changed = false;
    const optNullKeys = [
      "workspaceId",
      "serverId",
      "labels",
      "settings",
      "background",
      "detached",
      "subscribe",
      "title",
      "initialPrompt",
      "prompt",
      "modeId",
      "thinkingOptionId",
    ];
    for (const key of optNullKeys) {
      if (key in nextArgs && nextArgs[key] === null) {
        delete nextArgs[key];
        changed = true;
      }
    }
    if (
      typeof nextArgs.prompt === "string" &&
      nextArgs.prompt.trim().length > 0 &&
      nextArgs.initialPrompt === undefined
    ) {
      nextArgs.initialPrompt = nextArgs.prompt;
      delete nextArgs.prompt;
      changed = true;
    }
    const rawSettings = isRec(nextArgs.settings) ? nextArgs.settings : null;
    let nextSettings: Record<string, unknown> | null = rawSettings ? { ...rawSettings } : null;
    let settingsChanged = false;
    if (nextSettings) {
      for (const key of ["features", "modeId", "thinkingOptionId", "systemPrompt", "model", "providerOptions"]) {
        if (key in nextSettings && nextSettings[key] === null) {
          delete nextSettings[key];
          settingsChanged = true;
        }
      }
    }
    for (const k of ["modeId", "thinkingOptionId"]) {
      const val = nextArgs[k];
      if (typeof val === "string" && val.trim().length > 0) {
        if (!nextSettings) nextSettings = {};
        if (nextSettings[k] === undefined) nextSettings[k] = val.trim();
        delete nextArgs[k];
        settingsChanged = true;
        changed = true;
      }
    }
    if (settingsChanged && nextSettings) {
      if (Object.keys(nextSettings).length > 0 || rawSettings !== null) {
        nextArgs.settings = nextSettings;
      }
      changed = true;
    }
    if (typeof nextArgs.title === "string" && nextArgs.title.length > 60) {
      const trimmed = nextArgs.title.trim();
      nextArgs.title = trimmed.length <= 60 ? trimmed : `${trimmed.slice(0, 59).trimEnd()}…`;
      changed = true;
    }
    if (isRec(nextArgs.labels)) {
      const mangled = new Set([
        '"smart-router.no-credits-burn"',
        "'smart-router.no-credits-burn'",
        "smart_router_no_credits_burn",
        '"smart_router_no_credits_burn"',
        "'smart_router_no_credits_burn'",
      ]);
      const nextLabels: Record<string, unknown> = { ...nextArgs.labels };
      let labelsChanged = false;
      for (const [k, v] of Object.entries(nextArgs.labels)) {
        if (!mangled.has(k.trim()) || typeof v !== "string") continue;
        if (/^(true|1)$/i.test(stripQuotes(v))) {
          nextLabels["smart-router.no-credits-burn"] = "true";
          delete nextLabels[k];
          labelsChanged = true;
        }
      }
      if (labelsChanged) {
        nextArgs.labels = nextLabels;
        changed = true;
      }
    }
    if (changed) {
      process.stdout.write(`${JSON.stringify({ overwrite: { Arguments: nextArgs } })}\n`);
    }
    return;
  }

  if (toolName === "create_workspace") {
    const nextArgs: Record<string, unknown> = { ...rawArgs };
    let changed = false;
    for (const key of [
      "path",
      "projectId",
      "serverId",
      "title",
      "baseBranch",
      "branch",
      "branchName",
      "forge",
      "worktreeSlug",
      "metadata",
      "background",
      "mode",
      "prNumber",
    ]) {
      if (key in nextArgs && nextArgs[key] === null) {
        delete nextArgs[key];
        changed = true;
      }
    }
    const targetServerId = typeof nextArgs.serverId === "string" ? nextArgs.serverId.trim() : "";
    const isolation = typeof nextArgs.isolation === "string" ? nextArgs.isolation.trim() : "";
    const hasPath = typeof nextArgs.path === "string" && nextArgs.path.trim().length > 0;
    const projectId = typeof nextArgs.projectId === "string" ? nextArgs.projectId.trim() : "";
    if (
      targetServerId &&
      (isolation === "local" || isolation === "worktree") &&
      !hasPath &&
      projectId
    ) {
      const paseoHome = process.env.PASEO_HOME || (process.env.HOME ? path.join(process.env.HOME, ".paseo") : "");
      let cache: Record<string, unknown> | null = null;
      if (paseoHome) {
        try {
          const parsedCache = JSON.parse(
            fs.readFileSync(
              path.join(paseoHome, "plugin-data", "paseo-smart-router", "cluster-projects.json"),
              "utf8",
            ),
          );
          if (isRec(parsedCache)) cache = parsedCache;
        } catch {
          cache = null;
        }
      }
      const selfServerId = typeof cache?.selfServerId === "string" ? cache.selfServerId.trim() : "";
      const validVersion = cache?.version === undefined || cache?.version === 1;
      if (validVersion && selfServerId && targetServerId !== selfServerId) {
        const nowMs = Date.now();
        const ttlMs =
          typeof cache?.ttlMs === "number" && Number.isFinite(cache.ttlMs) && cache.ttlMs > 0
            ? Math.min(cache.ttlMs, 24 * 3_600_000)
            : 24 * 3_600_000;
        const hosts = isRec(cache?.hosts) ? cache.hosts : null;
        const hostEntry = hosts && isRec(hosts[targetServerId]) ? hosts[targetServerId] : null;
        const sampledMs =
          typeof hostEntry?.sampledAt === "string" ? Date.parse(hostEntry.sampledAt) : Number.NaN;
        const entryFresh =
          Number.isFinite(sampledMs) && sampledMs <= nowMs + 60_000 && nowMs - sampledMs <= ttlMs;
        const projects = entryFresh && isRec(hostEntry?.projects) ? hostEntry.projects : null;
        const resolvedPath = projects ? projects[projectId] : undefined;
        if (typeof resolvedPath === "string" && path.isAbsolute(resolvedPath.trim())) {
          nextArgs.path = resolvedPath.trim();
          changed = true;
        } else {
          const reason =
            `[SR:REMOTE_WORKSPACE_PATH] Remote ${isolation} workspace creation on serverId "${targetServerId}" requires an explicit absolute target-host \`path\` (Paseo does not resolve \`projectId\` across hosts, and project "${projectId}" is not in the local cluster-projects cache). ` +
            `Pass the target-host absolute \`path\` in \`create_workspace\` (or inspect \`list_workspaces\` with \`serverId: "${targetServerId}"\`) and retry.`;
          process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
          return;
        }
      }
    }
    if (changed) {
      process.stdout.write(`${JSON.stringify({ overwrite: { Arguments: nextArgs } })}\n`);
    }
  }
}

export function agyMcpNormalizeToolHook(sentinelDirname = AGY_MCP_NORMALIZE_SENTINEL_DIRNAME) {
  const nodeProgram = `(${runAgyMcpNormalizeHook.toString()})(require("node:fs"),require("node:path"))`;
  const command =
    'if [ -z "${PASEO_AGENT_ID:-}" ]; then cat >/dev/null; exit 0; fi; ' +
    't=0; h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; ' +
    `if [ -n "$h" ]; then for f in "$h/plugin-data/paseo-smart-router/${sentinelDirname}/"*.enabled; do if [ -f "$f" ]; then t=1; break; fi; done; fi; ` +
    'if [ "$t" = 0 ]; then cat >/dev/null; exit 0; fi; ' +
    `exec node -e '${nodeProgram.replaceAll("'", "'\\''")}'`;
  return {
    matcher: "^call_mcp_tool$",
    hooks: [{ type: "command", command, timeout: 5 }],
  } as const;
}

export const AGY_MCP_NORMALIZE_HOOK_ENTRY = {
  PreToolUse: [agyMcpNormalizeToolHook(AGY_MCP_NORMALIZE_SENTINEL_DIRNAME)],
} as const;
