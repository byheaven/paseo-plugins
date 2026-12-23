export type CalendarTimeBucketKey = "today" | "yesterday" | "last_7_days" | "earlier";

export interface CalendarTimeBucketSpec {
  readonly key: CalendarTimeBucketKey;
  readonly label: string;
}

export const CALENDAR_TIME_BUCKETS: readonly CalendarTimeBucketSpec[] = [
  { key: "today", label: "今天" },
  { key: "yesterday", label: "昨天" },
  { key: "last_7_days", label: "最近 7 天" },
  { key: "earlier", label: "更早" },
];

export function startOfLocalDayMs(timestampMs: number): number {
  const date = new Date(timestampMs);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function localCalendarDayKey(nowMs: number): string {
  const date = new Date(nowMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function resolveCalendarTimeBucket(
  timestampMs: number,
  nowMs: number,
): CalendarTimeBucketKey {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "earlier";
  }
  const todayStart = startOfLocalDayMs(nowMs);
  if (timestampMs >= todayStart) {
    return "today";
  }

  const nowDate = new Date(nowMs);
  const yesterdayStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1,
  ).getTime();
  if (timestampMs >= yesterdayStart) {
    return "yesterday";
  }

  const last7DaysStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 6,
  ).getTime();
  if (timestampMs >= last7DaysStart) {
    return "last_7_days";
  }

  return "earlier";
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** For text that can stay on screen past midnight, where a "today" would turn wrong. */
export function formatCalendarTimestamp(timestampMs: number, nowMs: number): string {
  const date = new Date(timestampMs);
  const year = date.getFullYear();
  const mmdd = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const day = year === new Date(nowMs).getFullYear() ? mmdd : `${year}-${mmdd}`;
  return `${day} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatContextualTimestamp(
  timestampMs: number,
  nowMs: number,
  options: { compact?: boolean } = {},
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const date = new Date(timestampMs);
  const nowDate = new Date(nowMs);
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const bucket = resolveCalendarTimeBucket(timestampMs, nowMs);

  if (bucket === "today") {
    return options.compact ? hhmm : `今天 ${hhmm}`;
  }
  if (bucket === "yesterday") {
    return options.compact ? "昨天" : `昨天 ${hhmm}`;
  }

  const mmdd = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (date.getFullYear() === nowDate.getFullYear()) {
    return options.compact ? mmdd : `${mmdd} ${hhmm}`;
  }
  const ymd = `${date.getFullYear()}-${mmdd}`;
  return options.compact ? ymd : `${ymd} ${hhmm}`;
}
