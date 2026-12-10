import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";

export interface ScheduleMetaEntry {
  id: string;
  name: string;
  archiveOnFinish: boolean;
}

const CACHE_TTL_MS = 30_000;
const CLI_TIMEOUT_MS = 5_000;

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
  if (!trimmed || !/^[A-Za-z0-9_-]+$/.test(trimmed)) return null;

  const paseoHome = resolvePaseoHome();
  const direct = await readScheduleFile(join(paseoHome, "schedules", `${trimmed}.json`));
  if (direct) return direct;

  const list = await listScheduleMeta(true);
  return list.find((entry) => entry.id === trimmed) ?? null;
}
