import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { ultraMonthlyWindow } from "../shared/omp-quota";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { missingGoogleGrant, ompDatabasePath } from "./omp-auth";
import { resolvePaseoHome } from "./paths";

export function parseOmpUsage(stdout: string, now: number): NormalizedUsageReport | null {
  try {
    const payload = JSON.parse(stdout);
    const google = payload.reports.filter((r: { provider: string }) => r.provider === "google-ai-ultra");
    if (google.length !== 1) return null;
    const { limits, fetchedAt } = google[0];
    const monthly = limits.find((limit: { id: string }) => limit.id === "monthly");
    const amount = monthly.amount;
    const used = Number.isFinite(amount.usedFraction) ? amount.usedFraction * 100
      : Number.isFinite(amount.used) && Number.isFinite(amount.limit) && amount.limit > 0
        ? amount.used / amount.limit * 100
        : amount.unit === "percent" ? amount.used : null;
    const reset = monthly.window.resetsAt;
    if (!Number.isFinite(used) || used < 0 || used > 100 || !Number.isFinite(reset) ||
        !Number.isFinite(fetchedAt) || fetchedAt > now + 5_000 || now - fetchedAt > 300_000 || reset <= now || reset > now + 32 * 86_400_000) {
      return null;
    }
    return {
      sourceId: "omp", ompGoogleUltra: true, status: "available", planLabel: null, balances: [],
      observedAt: new Date(fetchedAt).toISOString(),
      windows: [{
        id: "monthly", label: "Monthly allowance", usedPct: used, remainingPct: Number((100 - used).toFixed(6)),
        resetsAt: new Date(reset).toISOString(),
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
    if (sample) return [...reports.filter(r => r.sourceId !== "omp" || r.ompGoogleUltra === false), sample];
  } catch {
    // A missing sample provides no evidence of exhaustion.
  }
  return reports;
}
