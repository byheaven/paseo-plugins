import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { isUltraReport, ultraMonthlyWindow } from "../shared/omp-quota";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { missingGoogleGrant, ompDatabasePath } from "./omp-auth";
import { resolvePaseoHome } from "./paths";

export function parseOmpUsage(stdout: string, now: number): NormalizedUsageReport | null {
  try {
    const payload = JSON.parse(stdout);
    const google = payload.reports.filter((r: { provider: string }) => r.provider === "google-ai-ultra");
    if (google.length !== 1) return null;
    const { limits, fetchedAt } = google[0];
    if (!Array.isArray(limits) || !Number.isFinite(fetchedAt) || fetchedAt > now + 5_000 || now - fetchedAt > 300_000) {
      return null;
    }
    let best: { used: number; reset: number } | null = null;
    for (const limit of limits) {
      if (!limit || limit.id !== "monthly") continue;
      const amount = limit.amount;
      if (!amount || typeof amount !== "object") continue;
      const rawUsed = Number.isFinite(amount.usedFraction) ? amount.usedFraction * 100
        : Number.isFinite(amount.used) && Number.isFinite(amount.limit) && amount.limit > 0
          ? amount.used / amount.limit * 100
          : amount.unit === "percent" ? amount.used : null;
      const reset = limit.window?.resetsAt;
      if (rawUsed == null || !Number.isFinite(rawUsed) || rawUsed < 0 || !Number.isFinite(reset) ||
          reset <= now || reset > now + 32 * 86_400_000) {
        continue;
      }
      const used = Math.min(100, rawUsed);
      if (!best || used > best.used || (used === best.used && reset > best.reset)) {
        best = { used, reset };
      }
    }
    if (!best) return null;
    return {
      sourceId: "omp", ompGoogleUltra: true, status: "available", planLabel: null, balances: [],
      observedAt: new Date(fetchedAt).toISOString(),
      windows: [{
        id: "monthly", label: "Monthly allowance", usedPct: best.used, remainingPct: Number((100 - best.used).toFixed(6)),
        resetsAt: new Date(best.reset).toISOString(),
      }],
    };
  } catch {
    return null;
  }
}

export async function supplementOmpUsage(
  reports: NormalizedUsageReport[], env: Record<string, string>,
): Promise<NormalizedUsageReport[]> {
  if (ultraMonthlyWindow(reports, Date.now()) || reports.some(r => r.ompGoogleProblem)) return reports;
  try {
    // The default CLI must never stand in for a different profile or wrapper.
    const raw = await readFile(join(resolvePaseoHome(), "config.json"), "utf8").catch(error => {
      if (error.code === "ENOENT") return "{}";
      throw error;
    });
    const config = JSON.parse(raw);
    const omp = config.agents?.providers?.omp;
    if (omp?.enabled === false || omp?.command || omp?.extends || (omp?.env && Object.keys(omp.env).length)) return reports;
    const file = ompDatabasePath(env);
    if (!file || missingGoogleGrant(file, reports, Date.now())) return reports;
    const result = await execCommand("omp", ["usage", "--json"], { timeout: 5_000, env });
    const sample = parseOmpUsage(result.stdout, Date.now());
    if (sample) return [...reports.filter(r => r.sourceId !== "omp" || !isUltraReport(r)), sample];
  } catch {
    // A missing sample provides no evidence of exhaustion.
  }
  return reports;
}
