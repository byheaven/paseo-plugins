import { access, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  PARENT_SERVER_ID_LABEL_KEY,
  SCHEDULE_ID_LABEL_KEY,
  SCHEDULE_RUN_LABEL_KEY,
} from "../shared/agent-helpers";
import { PARENT_AGENT_ID_LABEL_KEY, residentBot } from "../shared/bot-identity";
import { labelToken } from "../shared/label-guards";
import {
  inferBaseFamilyFromId,
  isAntigravityFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import { resolveMergedProviderEnv } from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";

export const PASEO_AGY_GUARD_ACTIVE_ENV = "PASEO_AGY_GUARD_ACTIVE";
export const PASEO_AGY_SHELL_DETACH_ENV = "PASEO_AGY_SHELL_DETACH";

const CUSTOM_BOT_ROLE_KEY = "bot-identity.role";
const DISQUALIFYING_PRESENCE_KEYS = new Set<string>([
  PARENT_AGENT_ID_LABEL_KEY,
  PARENT_SERVER_ID_LABEL_KEY,
  SCHEDULE_ID_LABEL_KEY,
  SCHEDULE_RUN_LABEL_KEY,
  "paseo-bots.helper",
  "paseo-bots.routine",
  "paseo-bots.asked-by",
  "cheapskate.owner",
]);
const DISQUALIFYING_ACTIVE_KEYS = new Set<string>([
  "personal-assistants.schedule-run",
  "personal-assistants.memory-extractor",
  "personal-assistants.event-run",
  "personal-assistants.delegated-bot-id",
  "personal-assistants.delegation-task-id",
  "personal-assistants.unverified-hub-launch",
]);

interface AntigravityLaunch {
  noCredits: boolean;
  geminiDir?: string;
  appDataDir?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasDisqualifyingCarrierMarker(carrier: unknown): boolean {
  if (!isPlainObject(carrier)) return false;
  for (const [rawKey, rawValue] of Object.entries(carrier)) {
    if (rawValue === undefined) continue;
    const key = labelToken(rawKey);
    if (DISQUALIFYING_PRESENCE_KEYS.has(key)) return true;
    if (DISQUALIFYING_ACTIVE_KEYS.has(key) && rawValue !== null && rawValue !== false) return true;
    if (key === CUSTOM_BOT_ROLE_KEY) {
      if (typeof rawValue !== "string" || labelToken(rawValue) !== "resident") return true;
    }
  }
  return false;
}

// Fail-closed allowlist: only verified interactive resident bot chats retain temporary shell-detach.
export function shouldEnableAntigravityShellDetach(request: {
  readonly purpose?: string | null;
  readonly background?: boolean | null;
  readonly internal?: boolean | null;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, unknown>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): boolean {
  if (request.purpose !== "interactive") return false;
  if (request.background === true || request.internal === true) return false;
  if (typeof request.parentAgentId === "string") return false;
  if (hasDisqualifyingCarrierMarker(request.metadata)) return false;
  if (hasDisqualifyingCarrierMarker(request.labels)) return false;
  return residentBot(request) !== null;
}

// The built-in launch is observable without settings. Only an explicit false permits strict work.
export function parseAntigravityLaunch(command: unknown): AntigravityLaunch | null {
  if (!Array.isArray(command) || command[0] !== "agy" || !command.every(arg => typeof arg === "string")) {
    return null;
  }
  const result: AntigravityLaunch = { noCredits: false };
  const seen = new Set<string>();
  for (let i = 1; i < command.length; i++) {
    const arg: string = command[i];
    if (arg === "--") return null;
    const eq = arg.indexOf("=");
    const key = eq < 0 ? arg : arg.slice(0, eq);
    if (seen.has(key)) return null;
    seen.add(key);
    if (arg === "acp" || arg === "--disable-telemetry") continue;
    if (key !== "--settings" && key !== "--gemini-dir" && key !== "--app-data-dir") return null;
    const value: string | undefined = eq < 0 ? command[++i] : arg.slice(eq + 1);
    if (!value?.trim() || value.startsWith("-")) return null;
    if (key === "--settings") {
      // JSON.parse alone accepts duplicate keys, whose precedence may differ in the launcher.
      if (seen.has("acp") || !/^[ \t\r\n]*\{[ \t\r\n]*"useG1Credits"[ \t\r\n]*:[ \t\r\n]*false[ \t\r\n]*\}[ \t\r\n]*$/.test(value)) {
        return null;
      }
      result.noCredits = true;
    } else if (key === "--gemini-dir") {
      result.geminiDir = value;
    } else {
      result.appDataDir = value;
    }
  }
  return seen.has("acp") ? result : null;
}

export async function antigravitySessionWrap(
  provider: string, home = resolvePaseoHome(),
): Promise<[string, ...string[]] | undefined> {
  if (provider !== "antigravity" || process.platform === "win32") return;
  let config;
  try {
    config = JSON.parse((await readFile(join(home, "config.json"), "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Cannot read the Antigravity launch policy");
  }
  if (config.agents?.providers?.antigravity?.env?.PASEO_AGY_SESSION_GUARD !== "1") return;
  const root = config.plugins?.["paseo-smart-router"]?.path;
  if (typeof root !== "string" || !isAbsolute(root)) throw new Error("Missing Smart Router installation path");
  const script = join(root, "server", "antigravity-session.mjs");
  await access(script);
  return ["/usr/bin/env", "node", script];
}

function isNonZeroEnvValue(value: unknown): boolean {
  return value !== undefined && value !== "0";
}

export async function applyAntigravityShellDetachEnv(options: {
  readonly provider: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly wrap: boolean;
  readonly allowShellDetach: boolean;
  readonly providerMeta?: readonly ProviderRuntimeMeta[] | null;
  readonly home?: string;
}): Promise<{ readonly changed: boolean; readonly env: Record<string, string> }> {
  const currentEnv = options.env ?? {};
  if (options.wrap) {
    return {
      changed: true,
      env: {
        ...currentEnv,
        [PASEO_AGY_GUARD_ACTIVE_ENV]: "0",
        [PASEO_AGY_SHELL_DETACH_ENV]: options.allowShellDetach ? "1" : "0",
      },
    };
  }

  let isAgy = isAntigravityFamily(options.provider, options.providerMeta);
  let mergedProviderEnv: Record<string, unknown> = {};
  let configUnreadable = false;
  const home = options.home ?? resolvePaseoHome();
  try {
    const raw = await readFile(join(home, "config.json"), "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      agents?: { providers?: Record<string, unknown> };
    };
    const providers = parsed?.agents?.providers;
    if (isPlainObject(providers)) {
      const entry = providers[options.provider];
      if (!isAgy && isPlainObject(entry)) {
        const extendsProvider =
          typeof entry.extends === "string" && entry.extends.trim() ? entry.extends.trim() : null;
        isAgy =
          inferBaseFamilyFromId(options.provider, extendsProvider) === "better-paseo-antigravity" ||
          parseAntigravityLaunch(entry.command) !== null;
      }
      if (isAgy) {
        mergedProviderEnv = resolveMergedProviderEnv(providers, options.provider);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      configUnreadable = true;
    }
  }

  if (!isAgy) {
    return { changed: false, env: { ...currentEnv } };
  }

  const hasGuardLeak =
    configUnreadable ||
    isNonZeroEnvValue(currentEnv[PASEO_AGY_GUARD_ACTIVE_ENV]) ||
    process.env[PASEO_AGY_GUARD_ACTIVE_ENV] === "1" ||
    mergedProviderEnv[PASEO_AGY_GUARD_ACTIVE_ENV] === "1";
  const hasDetachLeak =
    isNonZeroEnvValue(currentEnv[PASEO_AGY_SHELL_DETACH_ENV]) ||
    process.env[PASEO_AGY_SHELL_DETACH_ENV] === "1" ||
    mergedProviderEnv[PASEO_AGY_SHELL_DETACH_ENV] === "1";

  if (!hasGuardLeak && !hasDetachLeak) {
    return { changed: false, env: { ...currentEnv } };
  }

  return {
    changed: true,
    env: {
      ...currentEnv,
      ...(hasGuardLeak ? { [PASEO_AGY_GUARD_ACTIVE_ENV]: "0" } : {}),
      ...(hasDetachLeak ? { [PASEO_AGY_SHELL_DETACH_ENV]: "0" } : {}),
    },
  };
}
