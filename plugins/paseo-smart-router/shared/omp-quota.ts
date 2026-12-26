import type { ProviderCooldownEntry } from "./provider-family";
import { DEFAULT_WEEKLY_CUTOFF_PCT } from "./settings";
import { isPartnerModel, type NormalizedUsageReport } from "./usage-types";

export function isOmpUltra(provider: string, model: string | null | undefined): boolean {
  return provider === "omp" && model?.trim().toLowerCase().startsWith("google-ai-ultra/") === true;
}

export function isMonthlyAllowanceError(message: string): boolean {
  return /monthly google ai ultra allowance|allowance in third-party apps/i.test(message);
}

export function appliesToModel(
  entry: ProviderCooldownEntry, provider: string, model: string | null | undefined,
): boolean {
  if (entry.provider !== provider) return false;
  if (entry.scope) return isOmpUltra(provider, model);
  if (entry.modelPool) {
    // Unknown model cannot prove which Antigravity pool it belongs to; fail closed.
    if (!model || !model.trim()) return true;
    const targetPool = isPartnerModel(model) ? "3p" : "gemini";
    return entry.modelPool === targetPool;
  }
  return true;
}

export function isUltraReport(report: NormalizedUsageReport): boolean {
  return report.sourceId === "omp" && (report.ompGoogleUltra ?? report.windows.some(w => w.id === "monthly"));
}

export function matchesUsage(
  report: NormalizedUsageReport, provider: string, model: string | null | undefined,
): boolean {
  if (report.sourceId !== provider) return false;
  if (provider !== "omp" || !model) return true;
  return isUltraReport(report) === isOmpUltra(provider, model);
}

export function ultraMonthlyWindow(
  reports: readonly NormalizedUsageReport[],
  now: number,
  cutoffPct: number = DEFAULT_WEEKLY_CUTOFF_PCT,
) {
  const threshold = Number.isFinite(cutoffPct) ? cutoffPct : DEFAULT_WEEKLY_CUTOFF_PCT;
  let result: { exhausted: boolean; used: number; reset: number | null } | null = null;
  for (const report of reports) {
    if (!isUltraReport(report) || report.status !== "available") continue;
    for (const window of report.windows) {
      if (window.id !== "monthly") continue;
      const reset = Date.parse(window.resetsAt ?? "");
      if (reset <= now) continue;
      const rawUsed = window.usedPct ?? (window.remainingPct == null ? null : 100 - window.remainingPct);
      if (rawUsed == null || !Number.isFinite(rawUsed) || rawUsed < 0) continue;
      const used = Math.min(100, rawUsed);
      const exhausted = used >= threshold;
      const validReset = Number.isFinite(reset) && reset - now <= 32 * 86_400_000 ? reset : null;
      const nextReset = validReset ?? 0;
      const prevReset = result?.reset ?? 0;
      if (
        !result ||
        (exhausted &&
          (!result.exhausted ||
            nextReset > prevReset ||
            (nextReset === prevReset && used > result.used))) ||
        (!result.exhausted && !exhausted && used > result.used)
      ) {
        result = { exhausted, used, reset: validReset };
      }
    }
  }
  return result;
}
