import type { ProviderCooldownEntry } from "./provider-family";
import type { NormalizedUsageReport } from "./usage-types";

export function isOmpUltra(provider: string, model: string | null | undefined): boolean {
  return provider === "omp" && model?.trim().toLowerCase().startsWith("google-ai-ultra/") === true;
}

export function isMonthlyAllowanceError(message: string): boolean {
  return /monthly google ai ultra allowance|allowance in third-party apps/i.test(message);
}

export function appliesToModel(
  entry: ProviderCooldownEntry, provider: string, model: string | null | undefined,
): boolean {
  return entry.provider === provider && (!entry.scope || isOmpUltra(provider, model));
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

export function ultraMonthlyWindow(reports: readonly NormalizedUsageReport[], now: number) {
  let result: { exhausted: boolean; reset: number | null } | null = null;
  for (const report of reports) {
    if (!isUltraReport(report) || report.status !== "available") continue;
    const window = report.windows.find(w => w.id === "monthly");
    if (!window) continue;
    const reset = Date.parse(window.resetsAt ?? "");
    if (reset <= now) continue;
    const used = window.usedPct ?? (window.remainingPct == null ? null : 100 - window.remainingPct);
    if (used == null || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const exhausted = used >= 95;
    const validReset = Number.isFinite(reset) && reset - now <= 32 * 86_400_000 ? reset : null;
    if (!result || (exhausted && (!result.exhausted || (validReset ?? 0) > (result.reset ?? 0)))) {
      result = { exhausted, reset: validReset };
    }
  }
  return result;
}
