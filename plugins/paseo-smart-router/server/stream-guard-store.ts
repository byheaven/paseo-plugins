import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  isTripRecordSuppressingTurn,
  parseStreamGuardLastTripMetadata,
  STREAM_GUARD_RECOVERY_SUPPRESS_WINDOW_MS,
  type StreamGuardLastTripMetadata,
} from "../shared/stream-guard";
import { resolvePluginDataDir } from "./paths";

const STORE_FILENAME = "stream-guard-trips.json";
const MAX_STORE_ENTRIES = 256;

interface StoredTripMap {
  readonly version: 1;
  readonly trips: Record<string, StreamGuardLastTripMetadata>;
}

function resolveStorePath(dataDir?: string | null): string {
  const base = dataDir?.trim() || resolvePluginDataDir();
  return join(base, STORE_FILENAME);
}

function readRawTrips(filePath: string, nowMs: number): Record<string, StreamGuardLastTripMetadata> {
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<StoredTripMap> | null;
    if (!raw || raw.version !== 1 || !raw.trips || typeof raw.trips !== "object") return {};
    const valid: Record<string, StreamGuardLastTripMetadata> = {};
    for (const [agentId, entry] of Object.entries(raw.trips)) {
      const parsed = parseStreamGuardLastTripMetadata(entry);
      if (!parsed) continue;
      const ts = Date.parse(parsed.occurredAt);
      if (!Number.isFinite(ts) || nowMs - ts > STREAM_GUARD_RECOVERY_SUPPRESS_WINDOW_MS) {
        continue;
      }
      valid[agentId] = parsed;
    }
    return valid;
  } catch {
    return {};
  }
}

function writeRawTrips(
  filePath: string,
  trips: Record<string, StreamGuardLastTripMetadata>,
): boolean {
  const entries = Object.entries(trips)
    .sort((a, b) => Date.parse(b[1].occurredAt) - Date.parse(a[1].occurredAt))
    .slice(0, MAX_STORE_ENTRIES);
  const pruned: Record<string, StreamGuardLastTripMetadata> = Object.fromEntries(entries);
  const payload: StoredTripMap = { version: 1, trips: pruned };
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    return false;
  }
}

export function readLocalStreamGuardTrip(
  agentId: string,
  nowMs = Date.now(),
  dataDir?: string | null,
): StreamGuardLastTripMetadata | null {
  const filePath = resolveStorePath(dataDir);
  const trips = readRawTrips(filePath, nowMs);
  return trips[agentId] ?? null;
}

export function writeLocalStreamGuardTrip(
  agentId: string,
  record: StreamGuardLastTripMetadata,
  nowMs = Date.now(),
  dataDir?: string | null,
): boolean {
  const filePath = resolveStorePath(dataDir);
  const trips = readRawTrips(filePath, nowMs);
  const existing = trips[agentId];
  if (existing && Date.parse(existing.occurredAt) > Date.parse(record.occurredAt)) {
    return true;
  }
  trips[agentId] = record;
  return writeRawTrips(filePath, trips);
}

export function isTurnSuppressedByLocalStreamGuardStore(
  agentId: string,
  turnId: string | null | undefined,
  referenceMs: number,
  lastUserMessageAt?: string | null,
  dataDir?: string | null,
): boolean {
  const record = readLocalStreamGuardTrip(agentId, referenceMs, dataDir);
  return isTripRecordSuppressingTurn(record, turnId, referenceMs, lastUserMessageAt);
}

export function hasDispatchedLocalStreamGuardCancel(
  agentId: string,
  turnId: string,
  nowMs = Date.now(),
  dataDir?: string | null,
): boolean {
  const record = readLocalStreamGuardTrip(agentId, nowMs, dataDir);
  if (!record || record.status === "completed_before_cancel") return false;
  return record.turnId === turnId;
}
