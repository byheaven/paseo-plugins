import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import { PARENT_AGENT_ID_LABEL_KEY } from "../shared/bot-identity";
import { SCHEDULE_ID_LABEL_KEY } from "../shared/types";

type SchedulePaseoLike = Pick<PluginHandlerContext["paseo"], "schedules">;

export interface ScheduleMetaEntry {
  id: string;
  name: string;
  archiveOnFinish: boolean;
}

const CACHE_TTL_MS = 30_000;
const SCHEDULE_ID = /^[A-Za-z0-9_-]+$/;

let cachedList: {
  sourceKey: string;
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
  "workspaceId" | "cwd" | "reason" | "purpose" | "labels"
>;

export const SCHEDULE_TITLE_KEY = "ask-inbox.scheduleTitle";

const scheduleRecord = z.object({
  id: z.string(),
  name: z.string().nullish(),
  prompt: z.string().optional(),
  cadence: z.object({ timezone: z.string().nullish() }).optional(),
  target: z.object({
    type: z.literal("new-agent"),
    config: z.object({
      cwd: z.string().optional(), isolation: z.string().nullish(),
      workspaceId: z.string().nullish(), archiveOnFinish: z.boolean().optional(),
    }),
  }),
  runs: z.array(z.object({
    id: z.string().min(1),
    workspaceId: z.string().nullish(),
    agentId: z.string().nullable(),
    status: z.string(),
    startedAt: z.string(),
    output: z.string().nullish(),
  })),
});

async function readRunHistory(
  id: string,
  home: string,
  legacyTitles?: Readonly<Record<string, string>>,
  paseo?: SchedulePaseoLike | null,
) {
  if (!SCHEDULE_ID.test(id)) return null;
  try {
    const rawSchedule =
      typeof paseo?.schedules?.inspect === "function"
        ? await paseo.schedules.inspect(id).catch(() => null)
        : JSON.parse(await readFile(join(home, "schedules", id + ".json"), "utf8"));
    if (!rawSchedule) return null;
    const schedule = scheduleRecord.parse(rawSchedule);
    if (schedule.id !== id || schedule.target.config.workspaceId) return null;
    const name = cleanScheduleDisplayName(schedule.name ?? "");
    const { cwd, isolation } = schedule.target.config;
    const legacy = cwd && legacyTitles && Object.hasOwn(legacyTitles, cwd) ? legacyTitles[cwd] : undefined;
    // Paseo seeds the workspace from the first nonempty prompt line even for an explicitly titled agent.
    const promptTitle = schedule.prompt?.trim().split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").slice(0, 60).trim() || null;
    const clock = new Intl.DateTimeFormat("sv-SE", {
      timeZone: schedule.cadence?.timezone?.trim() || "UTC",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
    // Repeated wall-clock minutes occur on retries and at the end of daylight saving time.
    const counts = new Map<string, number>();
    const runs = schedule.runs.map(run => ({ ...run, startedAt: Date.parse(run.startedAt) }))
      .filter(run => Number.isFinite(run.startedAt))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(run => {
        const parts = Object.fromEntries(clock.formatToParts(run.startedAt).map(p => [p.type, p.value]));
        const stamp = `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
        const minute = `${parts.year}-${stamp}`;
        const count = (counts.get(minute) ?? 0) + 1;
        counts.set(minute, count);
        const suffix = count === 1 ? "" : ` (${count})`;
        const local = (isolation ?? "local") === "local";
        return {
          ...run, promptTitle,
          title: local && name ? `${name} · ${stamp}${suffix}` : null,
          legacyTitle: local && legacy ? `${legacy} · ${minute}` : null,
        };
      });
    return { config: schedule.target.config, runs };
  } catch {
    return null;
  }
}

export async function getRetainedRuns(
  id: string,
  home = resolvePaseoHome(),
  legacyTitles?: Readonly<Record<string, string>>,
  paseo?: SchedulePaseoLike | null,
) {
  const history = await readRunHistory(id, home, legacyTitles, paseo);
  return history?.config.archiveOnFinish === false ? history.runs : [];
}

export type ScheduleRun = Awaited<ReturnType<typeof getRetainedRuns>>[number];

export async function localScheduleTitle(
  request: Opening & { readonly title?: string | null },
  home = resolvePaseoHome(),
  workspaceTitle?: string | null,
  paseo?: SchedulePaseoLike | null,
): Promise<string | null> {
  const id = request.labels[SCHEDULE_ID_LABEL_KEY];
  const runId = request.labels["paseo.schedule-run"];
  if (
    !id || !runId || !request.workspaceId ||
    request.reason !== "create" || request.purpose !== "interactive" ||
    request.labels[PARENT_AGENT_ID_LABEL_KEY]
  ) return null;

  // Provider switches also say "create", but Paseo has already bound the run by then.
  const history = await readRunHistory(id, home, undefined, paseo);
  if (
    !history || (history.config.isolation ?? "local") !== "local" ||
    !history.config.cwd || normalizeScheduleCwd(history.config.cwd) !== normalizeScheduleCwd(request.cwd)
  ) return null;
  const run = history.runs.find(entry => entry.id === runId);
  if (workspaceTitle && workspaceTitle !== request.title && workspaceTitle !== run?.promptTitle) return null;
  return run?.status === "running" && run.workspaceId === request.workspaceId && run.agentId === null
    ? run.title : null;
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

export function resetScheduleMetaCache(): void {
  cachedList = null;
}

export async function listScheduleMeta(
  forceRefresh = false,
  paseo?: SchedulePaseoLike | null,
): Promise<ScheduleMetaEntry[]> {
  const now = Date.now();
  const hasSdk = typeof paseo?.schedules?.list === "function";
  const paseoHome = resolvePaseoHome();
  const sourceKey = hasSdk ? "sdk" : `disk:${paseoHome}`;

  if (!forceRefresh && cachedList && cachedList.sourceKey === sourceKey && cachedList.expiresAt > now) {
    if (hasSdk) return cachedList.entries;
    const dirState = await readSchedulesDirMtime(paseoHome);
    if (dirState.readable && dirState.mtimeMs === cachedList.dirMtimeMs) {
      return cachedList.entries;
    }
  }

  if (hasSdk) {
    try {
      const summaries = await paseo!.schedules.list();
      const entries = (Array.isArray(summaries) ? summaries : [])
        .map(parseScheduleJson)
        .filter((entry): entry is ScheduleMetaEntry => entry !== null);
      cachedList = {
        sourceKey,
        expiresAt: now + CACHE_TTL_MS,
        dirMtimeMs: 0,
        entries,
      };
      return entries;
    } catch {
      return cachedList?.sourceKey === sourceKey ? cachedList.entries : [];
    }
  }

  const disk = await readSchedulesFromDisk(paseoHome);
  cachedList = {
    sourceKey,
    expiresAt: now + CACHE_TTL_MS,
    dirMtimeMs: disk.dirMtimeMs,
    entries: disk.entries,
  };
  return disk.entries;
}

export async function getScheduleMetaById(
  scheduleId: string,
  paseo?: SchedulePaseoLike | null,
): Promise<ScheduleMetaEntry | null> {
  const trimmed = scheduleId.trim();
  if (!trimmed || !SCHEDULE_ID.test(trimmed)) return null;

  if (typeof paseo?.schedules?.inspect === "function") {
    const inspected = await paseo.schedules.inspect(trimmed).catch(() => null);
    const parsed = parseScheduleJson(inspected);
    if (parsed) return parsed;
  }

  const paseoHome = resolvePaseoHome();
  const direct = await readScheduleFile(join(paseoHome, "schedules", `${trimmed}.json`));
  if (direct) return direct;

  const list = await listScheduleMeta(true, paseo);
  return list.find((entry) => entry.id === trimmed) ?? null;
}

export interface ActiveScheduleTargets {
  readonly offendingFiles?: readonly string[];
  readonly readable: boolean;
  readonly agentIds: ReadonlySet<string>;
  readonly workspaceIds: ReadonlySet<string>;
  readonly cwds: ReadonlySet<string>;
  readonly statuses?: ReadonlyMap<string, string>;
}

function normalizeScheduleCwd(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/[\\/]+$/, "");
}

const terminalScheduleStatuses = new Set([
  "completed", "expired", "finished", "canceled", "cancelled", "succeeded", "deleted", "archived",
]);
const terminalRunStatuses = new Set([...terminalScheduleStatuses, "failed", "skipped", "timed_out"]);
const knownScheduleStatuses = new Set([...terminalScheduleStatuses, "active", "running", "paused", "disabled"]);

/** A schedule can stop accepting new work while its last run is still live. */
export async function listActiveScheduleTargets(
  paseoHome = resolvePaseoHome(),
): Promise<ActiveScheduleTargets> {
  const agentIds = new Set<string>();
  const workspaceIds = new Set<string>();
  const cwds = new Set<string>();
  const statuses = new Map<string, string>();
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

  const offendingFiles: string[] = [];
  await Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .map(async (file) => {
        try {
          const parsed = JSON.parse(await readFile(join(dir, file), "utf8")) as Record<string, unknown>;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            offendingFiles.push(file);
            return;
          }
          const runs = parsed.runs === undefined ? [] : parsed.runs;
          if (!Array.isArray(runs) || (parsed.status != null && typeof parsed.status !== "string")) {
            offendingFiles.push(file);
            return;
          }
          const status = parsed.status?.trim().toLowerCase() ??
            (parsed.enabled === false ? "disabled" : parsed.paused === true ? "paused" : "unknown");
          const summary = knownScheduleStatuses.has(status) ? status : "unknown";
          let hasLiveRun = false;
          const protect = (targets: Set<string>, id: string) => {
            targets.add(id);
            statuses.set(id, hasLiveRun ? summary + "_with_live_run" : summary);
          };
          for (const run of runs) {
            if (!run || typeof run !== "object" || Array.isArray(run) || typeof run.status !== "string") {
              offendingFiles.push(file);
              return;
            }
            if (terminalRunStatuses.has(run.status.trim().toLowerCase())) continue;
            hasLiveRun = true;
            if (typeof run.agentId === "string" && run.agentId.trim()) protect(agentIds, run.agentId.trim());
            if (typeof run.workspaceId === "string" && run.workspaceId.trim()) protect(workspaceIds, run.workspaceId.trim());
          }

          const inactive = status === "paused" || status === "disabled" || terminalScheduleStatuses.has(status);
          // A new run may not yet have an agent or workspace ID of its own.
          if (inactive && !hasLiveRun) return;

          const target =
            parsed.target && typeof parsed.target === "object" && !Array.isArray(parsed.target)
              ? (parsed.target as Record<string, unknown>)
              : null;
          if (!target || typeof target.type !== "string" || !target.type.trim()) {
            offendingFiles.push(file);
            return;
          }

          if (target.type === "existing-agent" || target.type === "agent") {
            const agentId = typeof target.agentId === "string" ? target.agentId.trim() : "";
            const workspaceId = typeof target.workspaceId === "string" ? target.workspaceId.trim() : "";
            if (!agentId && !workspaceId) {
              offendingFiles.push(file);
              return;
            }
            if (agentId) protect(agentIds, agentId);
            if (workspaceId) protect(workspaceIds, workspaceId);
          } else if (target.type === "new-agent") {
            const cfg =
              target.config && typeof target.config === "object" && !Array.isArray(target.config)
                ? (target.config as Record<string, unknown>)
                : null;
            if (!cfg) {
              offendingFiles.push(file);
              return;
            }
            const cfgWorkspaceId = typeof cfg.workspaceId === "string" ? cfg.workspaceId.trim() : "";
            if (cfgWorkspaceId) protect(workspaceIds, cfgWorkspaceId);
            const cfgCwd = normalizeScheduleCwd(cfg.cwd);
            if (cfgCwd) protect(cwds, cfgCwd);
            if (!cfgWorkspaceId && !cfgCwd) offendingFiles.push(file);
          } else {
            offendingFiles.push(file);
            return;
          }
        } catch {
          offendingFiles.push(file);
        }
      }),
  );

  return { readable: !offendingFiles.length, offendingFiles: offendingFiles.sort(), agentIds, workspaceIds, cwds, statuses };
}
