import { isPartnerModel, type NormalizedUsageWindow } from "./usage-types";

export type AntigravityPoolId = "gemini" | "3p";

export type AntigravityPoolStateKind =
  | "missing"
  | "incomplete"
  | "exhausted_weekly"
  | "exhausted_session"
  | "unactivated"
  | "healthy";

export interface AntigravityPoolWindowLike {
  id?: string;
  windowId?: string;
  label?: string;
  usedPct: number | null;
  remainingPct: number | null;
  resetsAt?: string | null;
  resetsAtMs?: number | null;
  durationSeconds?: number | null;
  fiveHourDisabled?: boolean;
}

export interface ClassifiedAntigravityPool<W extends AntigravityPoolWindowLike> {
  pool: AntigravityPoolId;
  kind: AntigravityPoolStateKind;
  weekly: W | null;
  session: W | null;
  weeklyUsedPct: number | null;
  weeklyRemainingPct: number | null;
  weeklyResetsAtMs: number | null;
  sessionUsedPct: number | null;
  sessionRemainingPct: number | null;
  sessionResetsAtMs: number | null;
  fiveHourOptional: boolean;
}

// Reject zero/epoch sentinels (e.g. 0001-01-01T00:00:00Z, 1970-01-01T00:00:00Z) while accepting all real timestamps.
export const MIN_REAL_AGY_RESET_EPOCH_MS = Date.UTC(2020, 0, 1);

const STRICT_ISO_DATETIME_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function parseAntigravityResetTime(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_ISO_DATETIME_OFFSET_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < MIN_REAL_AGY_RESET_EPOCH_MS) return null;
  return trimmed;
}

export function antigravityPoolForModel(model: string | null | undefined): AntigravityPoolId {
  return isPartnerModel(model) ? "3p" : "gemini";
}

export function antigravityPoolForWindowId(id: string | null | undefined): AntigravityPoolId | null {
  const low = (id ?? "").trim().toLowerCase();
  if (low === "gemini-weekly" || low === "gemini-5h") return "gemini";
  if (low === "3p-weekly" || low === "3p-5h") return "3p";
  return null;
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function readWindowUsedPct(w: AntigravityPoolWindowLike | null): number | null {
  if (!w) return null;
  if (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) return clampPct(w.usedPct);
  if (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)) {
    return clampPct(100 - w.remainingPct);
  }
  return null;
}

function readWindowRemainingPct(w: AntigravityPoolWindowLike | null): number | null {
  if (!w) return null;
  if (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)) {
    return clampPct(w.remainingPct);
  }
  if (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) {
    return clampPct(100 - w.usedPct);
  }
  return null;
}

function readFutureResetMs(w: AntigravityPoolWindowLike | null, nowMs: number): number | null {
  if (!w) return null;
  let ms: number | null = null;
  if (typeof w.resetsAtMs === "number" && Number.isFinite(w.resetsAtMs)) {
    ms = w.resetsAtMs;
  } else if (typeof w.resetsAt === "string" && w.resetsAt.trim()) {
    const parsed = Date.parse(w.resetsAt);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  if (ms === null || ms < MIN_REAL_AGY_RESET_EPOCH_MS || ms <= nowMs) return null;
  return ms;
}

function getWindowId(w: AntigravityPoolWindowLike): string {
  return (w.windowId ?? w.id ?? "").trim().toLowerCase();
}

export function isAntigravityPoolSessionOptional(
  pool: AntigravityPoolId,
  weekly: AntigravityPoolWindowLike,
): boolean {
  if (weekly.fiveHourDisabled === true) return true;
  const used = readWindowUsedPct(weekly);
  return pool === "3p" && used === 0;
}

/**
 * Single canonical classifier for Antigravity (`gemini` / `3p`) pools across routing, auto-resume,
 * cooldown thaw, rebound admission, preferred-native hints, and unactivated rolling-timer ignition.
 * Guarantees mutually exclusive states (`unactivated` is checked before `healthy` and never overlaps
 * with normal expiring surplus; `exhausted_weekly` precedes missing-5h checks so disabled/omitted 5h
 * on an exhausted weekly pool always reports exhaustion rather than unavailable/unknown).
 */
export function classifyAntigravityPool<W extends AntigravityPoolWindowLike>(params: {
  pool: AntigravityPoolId;
  windows: readonly W[];
  nowMs: number;
  weeklyCutoffPct: number;
  sessionCutoffPct: number;
  requireSessionWindow?: boolean;
}): ClassifiedAntigravityPool<W> {
  const { pool, windows, nowMs, weeklyCutoffPct, sessionCutoffPct } = params;
  const weeklyId = `${pool}-weekly`;
  const sessionId = `${pool}-5h`;

  const weekly = windows.find((w) => getWindowId(w) === weeklyId) ?? null;
  const session = windows.find((w) => getWindowId(w) === sessionId) ?? null;

  const weeklyUsedPct = readWindowUsedPct(weekly);
  const weeklyRemainingPct = readWindowRemainingPct(weekly);
  const weeklyResetsAtMs = readFutureResetMs(weekly, nowMs);
  const sessionUsedPct = readWindowUsedPct(session);
  const sessionRemainingPct = readWindowRemainingPct(session);
  const sessionResetsAtMs = readFutureResetMs(session, nowMs);

  const base = {
    pool,
    weekly,
    session,
    weeklyUsedPct,
    weeklyRemainingPct,
    weeklyResetsAtMs,
    sessionUsedPct,
    sessionRemainingPct,
    sessionResetsAtMs,
  };

  if (!weekly || weeklyUsedPct === null || weeklyRemainingPct === null) {
    if (session !== null && sessionUsedPct !== null && sessionUsedPct >= sessionCutoffPct) {
      return { ...base, kind: "exhausted_session", fiveHourOptional: false };
    }
    return { ...base, kind: "missing", fiveHourOptional: false };
  }

  const fiveHourOptional =
    isAntigravityPoolSessionOptional(pool, weekly) || params.requireSessionWindow === false;

  if (weeklyUsedPct >= weeklyCutoffPct) {
    return { ...base, kind: "exhausted_weekly", fiveHourOptional };
  }

  if (session !== null && sessionUsedPct !== null) {
    if (sessionUsedPct >= sessionCutoffPct) {
      return { ...base, kind: "exhausted_session", fiveHourOptional };
    }
  } else if (!fiveHourOptional) {
    return { ...base, kind: "incomplete", fiveHourOptional: false };
  }

  if (
    pool === "3p" &&
    weeklyUsedPct === 0 &&
    weeklyRemainingPct === 100 &&
    (session === null || sessionUsedPct === 0) &&
    (weeklyResetsAtMs === null ||
      weekly.fiveHourDisabled === true ||
      session === null ||
      sessionResetsAtMs === null)
  ) {
    return { ...base, kind: "unactivated", fiveHourOptional };
  }

  return { ...base, kind: "healthy", fiveHourOptional };
}

/**
 * Normalizes a freshly sampled Antigravity window set per pool:
 * - For `3p` windows at 100% remaining (`usedPct === 0`), any elapsed `resetsAt <= sampledAt`
 *   reflects the prior cycle before rolling-timer ignition and normalizes to `resetsAt: null`.
 * - For consumed windows (`remainingPct < 100`), an elapsed `resetsAt <= sampledAt` invalidates
 *   only that pool while keeping the sibling pool intact.
 */
export function normalizeSampledAntigravityWindows(
  windows: readonly NormalizedUsageWindow[],
  sampledAt: number,
): { windows: NormalizedUsageWindow[]; droppedAnyPool: boolean } {
  const byPool: Record<AntigravityPoolId, NormalizedUsageWindow[]> = { gemini: [], "3p": [] };
  for (const w of windows) {
    const pool = antigravityPoolForWindowId(w.id);
    if (pool) byPool[pool].push(w);
  }

  const kept: NormalizedUsageWindow[] = [];
  let droppedAnyPool = false;

  for (const pool of ["gemini", "3p"] as const) {
    const poolWins = byPool[pool];
    if (poolWins.length === 0) continue;
    const normalizedPool: NormalizedUsageWindow[] = [];
    let poolExpired = false;

    for (const w of poolWins) {
      if (!w.resetsAt) {
        normalizedPool.push(w);
        continue;
      }
      const parsedReset = parseAntigravityResetTime(w.resetsAt);
      const resetMs = parsedReset ? Date.parse(parsedReset) : Number.NaN;
      if (!Number.isFinite(resetMs)) {
        normalizedPool.push({ ...w, resetsAt: null });
        continue;
      }
      if (resetMs <= sampledAt) {
        const used = readWindowUsedPct(w);
        if (pool === "3p" && used === 0) {
          normalizedPool.push({ ...w, resetsAt: null });
        } else {
          poolExpired = true;
          break;
        }
      } else {
        normalizedPool.push({ ...w, resetsAt: parsedReset });
      }
    }

    if (poolExpired) {
      droppedAnyPool = true;
    } else {
      kept.push(...normalizedPool);
    }
  }

  return { windows: kept, droppedAnyPool };
}

/**
 * Filters cached Antigravity windows at read time (`now`) strictly per pool so an expiring
 * `gemini-5h` window never hides a still-valid `3p-weekly` pool (or vice versa).
 */
export function filterLiveAntigravityWindows(
  windows: readonly NormalizedUsageWindow[],
  now: number,
): NormalizedUsageWindow[] {
  const byPool: Record<AntigravityPoolId, NormalizedUsageWindow[]> = { gemini: [], "3p": [] };
  for (const w of windows) {
    const pool = antigravityPoolForWindowId(w.id);
    if (pool) byPool[pool].push(w);
  }

  const live: NormalizedUsageWindow[] = [];
  for (const pool of ["gemini", "3p"] as const) {
    const poolWins = byPool[pool];
    if (poolWins.length === 0) continue;
    const anyExpired = poolWins.some((w) => {
      if (!w.resetsAt) return false;
      const ms = Date.parse(w.resetsAt);
      return Number.isFinite(ms) && ms <= now;
    });
    if (!anyExpired) {
      live.push(...poolWins);
    }
  }
  return live;
}
