import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execCommand, type PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { PARENT_AGENT_ID_LABEL_KEY } from "../shared/bot-identity";
import type { AskInboxConfig } from "../shared/settings";
import { SCHEDULE_ID_LABEL_KEY } from "../shared/types";

export interface ScheduleMetaEntry {
  id: string;
  name: string;
  archiveOnFinish: boolean;
}

const CACHE_TTL_MS = 30_000;
const CLI_TIMEOUT_MS = 5_000;
const SCHEDULE_ID = /^[A-Za-z0-9_-]+$/;

let cachedList: {
  paseoHome: string;
  expiresAt: number;
  dirMtimeMs: number;
  entries: ScheduleMetaEntry[];
} | null = null;

function resolvePaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv || join(homedir(), ".paseo");
}

type Opening = Pick<
  PluginSessionOpenRequest,
  "agentId" | "workspaceId" | "cwd" | "reason" | "purpose" | "labels"
>;

export async function localScheduleTitle(
  request: Opening,
  config: AskInboxConfig,
  home = resolvePaseoHome(),
): Promise<string | null> {
  const titles = config.localScheduleWorkspaceTitles;
  if (!titles || !Object.hasOwn(titles, request.cwd)) return null;
  const prefix = titles[request.cwd];
  const id = request.labels[SCHEDULE_ID_LABEL_KEY];
  const runId = request.labels["paseo.schedule-run"];
  if (
    !prefix || !id || !SCHEDULE_ID.test(id) || !runId || !request.workspaceId ||
    request.reason !== "create" || request.purpose !== "interactive" ||
    request.labels[PARENT_AGENT_ID_LABEL_KEY]
  ) return null;

  // Labels can be copied. Paseo records the workspace before launching the owner,
  // then binds the agent. Provider switches also say "create" but already have an owner.
  const raw = await readFile(join(home, "schedules", id + ".json"), "utf8");
  const schedule = JSON.parse(raw);
  const target = schedule?.target;
  if (
    schedule?.id !== id || target?.type !== "new-agent" ||
    target.config?.cwd !== request.cwd || (target.config.isolation ?? "local") !== "local" ||
    !Array.isArray(schedule.runs)
  ) return null;
  const run = schedule.runs.find((entry: { id: string }) => entry?.id === runId);
  if (
    run?.status !== "running" || run.workspaceId !== request.workspaceId ||
    run.agentId !== null || !run.startedAt
  ) return null;

  const stamp = new Intl.DateTimeFormat("sv-SE", {
    timeZone: schedule.cadence?.timezone ?? "UTC",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(run.startedAt));
  return `${prefix} · ${stamp}`;
}

export function cleanScheduleDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  const stripped = trimmed
    .replace(
      /[（(]\s*(?:(?:每日|每天|工作日|周末|每周|周[一二三四五六日天]|每月)\s*)?(?:\d{1,2}:\d{2})(?:\s*(?:SGT|UTC|CST|PST|PDT|EST|EDT|GMT[+-]\d+))?\s*[）)]\s*$/i,
      "",
    )
    .trim();
  return stripped || trimmed;
}

function parseScheduleJson(raw: unknown): ScheduleMetaEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) return null;
  const rawName = typeof obj.name === "string" ? obj.name : "";
  const target =
    obj.target && typeof obj.target === "object" && !Array.isArray(obj.target)
      ? (obj.target as Record<string, unknown>)
      : null;
  const config =
    target?.config && typeof target.config === "object" && !Array.isArray(target.config)
      ? (target.config as Record<string, unknown>)
      : null;
  const archiveOnFinish = config?.archiveOnFinish !== false;

  return {
    id,
    name: cleanScheduleDisplayName(rawName),
    archiveOnFinish,
  };
}

async function readScheduleFile(filePath: string): Promise<ScheduleMetaEntry | null> {
  try {
    const rawText = await readFile(filePath, "utf8");
    return parseScheduleJson(JSON.parse(rawText));
  } catch {
    return null;
  }
}

async function readSchedulesDirMtime(paseoHome: string): Promise<{
  readable: boolean;
  exists: boolean;
  mtimeMs: number;
}> {
  const dir = join(paseoHome, "schedules");
  try {
    const info = await stat(dir);
    return { readable: true, exists: info.isDirectory(), mtimeMs: info.mtimeMs };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { readable: true, exists: false, mtimeMs: 0 };
    }
    return { readable: false, exists: false, mtimeMs: -1 };
  }
}

async function readSchedulesFromDisk(paseoHome: string): Promise<{
  readable: boolean;
  dirMtimeMs: number;
  entries: ScheduleMetaEntry[];
}> {
  const dirState = await readSchedulesDirMtime(paseoHome);
  if (!dirState.readable) {
    return { readable: false, dirMtimeMs: -1, entries: [] };
  }
  if (!dirState.exists) {
    return { readable: true, dirMtimeMs: 0, entries: [] };
  }

  const dir = join(paseoHome, "schedules");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { readable: true, dirMtimeMs: 0, entries: [] };
    }
    return { readable: false, dirMtimeMs: -1, entries: [] };
  }

  const jsonFiles = names.filter((name) => name.endsWith(".json"));
  const entries = await Promise.all(jsonFiles.map((file) => readScheduleFile(join(dir, file))));
  return {
    readable: true,
    dirMtimeMs: dirState.mtimeMs,
    entries: entries.filter((entry): entry is ScheduleMetaEntry => entry !== null),
  };
}

async function readSchedulesFromCli(paseoHome: string): Promise<ScheduleMetaEntry[]> {
  const args = ["schedule", "ls", "--home", paseoHome, "--json"];
  try {
    const { stdout } = await execCommand("paseo", args, { timeout: CLI_TIMEOUT_MS }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" || process.platform !== "darwin") throw error;
        return execCommand("/Applications/Paseo.app/Contents/Resources/bin/paseo", args, {
          timeout: CLI_TIMEOUT_MS,
        });
      },
    );
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return [];
    const results: ScheduleMetaEntry[] = [];
    for (const row of parsed) {
      const entry = parseScheduleJson(row);
      if (entry) results.push(entry);
    }
    return results;
  } catch {
    return [];
  }
}

export function resetScheduleMetaCache(): void {
  cachedList = null;
}

export async function listScheduleMeta(forceRefresh = false): Promise<ScheduleMetaEntry[]> {
  const now = Date.now();
  const paseoHome = resolvePaseoHome();
  if (!forceRefresh && cachedList && cachedList.paseoHome === paseoHome && cachedList.expiresAt > now) {
    const dirState = await readSchedulesDirMtime(paseoHome);
    if (dirState.readable && dirState.mtimeMs === cachedList.dirMtimeMs) {
      return cachedList.entries;
    }
  }

  const disk = await readSchedulesFromDisk(paseoHome);
  const entries = disk.readable ? disk.entries : await readSchedulesFromCli(paseoHome);

  cachedList = {
    paseoHome,
    expiresAt: now + CACHE_TTL_MS,
    dirMtimeMs: disk.dirMtimeMs,
    entries,
  };
  return entries;
}

export async function getScheduleMetaById(scheduleId: string): Promise<ScheduleMetaEntry | null> {
  const trimmed = scheduleId.trim();
  if (!trimmed || !SCHEDULE_ID.test(trimmed)) return null;

  const paseoHome = resolvePaseoHome();
  const direct = await readScheduleFile(join(paseoHome, "schedules", `${trimmed}.json`));
  if (direct) return direct;

  const list = await listScheduleMeta(true);
  return list.find((entry) => entry.id === trimmed) ?? null;
}

export interface ActiveScheduleTargets {
  readonly readable: boolean;
  readonly agentIds: ReadonlySet<string>;
  readonly workspaceIds: ReadonlySet<string>;
  readonly cwds: ReadonlySet<string>;
}

function normalizeScheduleCwd(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/[\\/]+$/, "");
}

/** Fail-closed scan of enabled schedules targeting existing agents, workspaces, or worktree cwds. */
export async function listActiveScheduleTargets(
  paseoHome = resolvePaseoHome(),
): Promise<ActiveScheduleTargets> {
  const agentIds = new Set<string>();
  const workspaceIds = new Set<string>();
  const cwds = new Set<string>();
  const dirState = await readSchedulesDirMtime(paseoHome);
  if (!dirState.readable) return { readable: false, agentIds, workspaceIds, cwds };
  if (!dirState.exists) return { readable: true, agentIds, workspaceIds, cwds };

  const dir = join(paseoHome, "schedules");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { readable: true, agentIds, workspaceIds, cwds };
    }
    return { readable: false, agentIds, workspaceIds, cwds };
  }

  let readable = true;
  await Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map(async (file) => {
        try {
          const parsed = JSON.parse(await readFile(join(dir, file), "utf8")) as Record<string, unknown>;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            readable = false;
            return;
          }
          if (
            parsed.enabled === false ||
            parsed.paused === true ||
            parsed.status === "paused" ||
            parsed.status === "disabled"
          ) {
            return;
          }
          const target =
            parsed.target && typeof parsed.target === "object" && !Array.isArray(parsed.target)
              ? (parsed.target as Record<string, unknown>)
              : null;
          if (!target || typeof target.type !== "string" || !target.type.trim()) {
            readable = false;
            return;
          }

          if (target.type === "existing-agent" || target.type === "agent") {
            const agentId = typeof target.agentId === "string" ? target.agentId.trim() : "";
            const workspaceId = typeof target.workspaceId === "string" ? target.workspaceId.trim() : "";
            if (!agentId && !workspaceId) {
              readable = false;
              return;
            }
            if (agentId) agentIds.add(agentId);
            if (workspaceId) workspaceIds.add(workspaceId);
          } else if (target.type === "new-agent") {
            const cfg =
              target.config && typeof target.config === "object" && !Array.isArray(target.config)
                ? (target.config as Record<string, unknown>)
                : null;
            if (!cfg) {
              readable = false;
              return;
            }
            const cfgWorkspaceId = typeof cfg.workspaceId === "string" ? cfg.workspaceId.trim() : "";
            if (cfgWorkspaceId) workspaceIds.add(cfgWorkspaceId);
            const cfgCwd = normalizeScheduleCwd(cfg.cwd);
            if (cfgCwd) cwds.add(cfgCwd);
          } else {
            readable = false;
            return;
          }

          if (Array.isArray(parsed.runs)) {
            for (const run of parsed.runs) {
              if (!run || typeof run !== "object" || Array.isArray(run)) continue;
              const rec = run as Record<string, unknown>;
              const st = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
              if (st === "running" || st === "queued" || st === "pending") {
                if (typeof rec.agentId === "string" && rec.agentId.trim()) agentIds.add(rec.agentId.trim());
                if (typeof rec.workspaceId === "string" && rec.workspaceId.trim()) {
                  workspaceIds.add(rec.workspaceId.trim());
                }
              }
            }
          }
        } catch {
          readable = false;
        }
      }),
  );

  return { readable, agentIds, workspaceIds, cwds };
}
