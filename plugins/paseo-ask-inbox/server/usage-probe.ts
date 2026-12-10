import { homedir } from "node:os";
import { execCommand } from "@getpaseo/plugin/server";
import { z } from "zod";
import type {
  NormalizedUsageBalance,
  NormalizedUsageReport,
  NormalizedUsageWindow,
} from "../shared/auto-resume";

const CLI_TIMEOUT_MS = 20_000;

const usageWindowSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  usedPct: z.number().nullable().optional(),
  remainingPct: z.number().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  durationSeconds: z.number().nullable().optional(),
});

const usageBalanceSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  remaining: z.number().nullable().optional(),
  unit: z.string().optional(),
});

const cliUsageEntrySchema = z.object({
  sourceId: z.string(),
  report: z
    .object({
      status: z.string(),
      planLabel: z.string().nullable().optional(),
      windows: z.array(usageWindowSchema).optional(),
      balances: z.array(usageBalanceSchema).nullable().optional(),
    })
    .optional(),
});

const cliUsageOutputSchema = z.array(cliUsageEntrySchema);

function normalizeWindows(raw: readonly z.output<typeof usageWindowSchema>[] | undefined): NormalizedUsageWindow[] {
  return (raw ?? []).map((w) => ({
    id: w.id,
    label: w.label?.trim() || w.id,
    usedPct: typeof w.usedPct === "number" && Number.isFinite(w.usedPct) ? w.usedPct : null,
    remainingPct:
      typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? w.remainingPct : null,
    resetsAt: typeof w.resetsAt === "string" && w.resetsAt.trim() ? w.resetsAt.trim() : null,
    durationSeconds:
      typeof w.durationSeconds === "number" && Number.isFinite(w.durationSeconds)
        ? w.durationSeconds
        : null,
  }));
}

function normalizeBalances(
  raw: readonly z.output<typeof usageBalanceSchema>[] | null | undefined,
): NormalizedUsageBalance[] {
  return (raw ?? []).map((b) => ({
    id: b.id,
    label: b.label?.trim() || b.id,
    remaining: typeof b.remaining === "number" && Number.isFinite(b.remaining) ? b.remaining : null,
    unit: b.unit?.trim() || "",
  }));
}

function normalizeStatus(status: string | undefined): NormalizedUsageReport["status"] {
  if (status === "available") return "available";
  if (status === "unavailable") return "unavailable";
  return "error";
}

function parseCliUsageJson(stdout: string): NormalizedUsageReport[] | null {
  try {
    const parsed = cliUsageOutputSchema.safeParse(JSON.parse(stdout));
    if (!parsed.success) return null;
    return parsed.data.map((entry) => ({
      sourceId: entry.sourceId,
      status: normalizeStatus(entry.report?.status),
      planLabel: entry.report?.planLabel?.trim() || null,
      windows: normalizeWindows(entry.report?.windows),
      balances: normalizeBalances(entry.report?.balances),
    }));
  } catch {
    return null;
  }
}

export interface UsageProbeApi {
  providers?: {
    listUsage(options?: { requestId?: string }): Promise<{
      providers?: Array<{
        providerId: string;
        status: string;
        planLabel?: string | null;
        windows?: Array<{
          id: string;
          label?: string;
          usedPct?: number | null;
          remainingPct?: number | null;
          resetsAt?: string | null;
        }>;
        balances?: Array<{
          id: string;
          label?: string;
          remaining?: number | null;
          unit?: string;
        }>;
      }>;
    }>;
  };
}

function buildProbeEnv(): Record<string, string> {
  const home = homedir();
  const extraPath = [`${home}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin"].join(":");
  const basePath = process.env.PATH ?? "/usr/bin:/bin";
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  env.PATH = `${extraPath}:${basePath}`;
  return env;
}

export async function probeLiveUsage(
  paseo: UsageProbeApi,
  options?: { forceRefresh?: boolean },
): Promise<NormalizedUsageReport[]> {
  const args = options?.forceRefresh
    ? ["usage", "ls", "--refresh", "--json"]
    : ["usage", "ls", "--json"];

  try {
    const result = await execCommand("paseo", args, {
      timeout: CLI_TIMEOUT_MS,
      env: buildProbeEnv(),
    });
    if (result.stdout.trim()) {
      const parsed = parseCliUsageJson(result.stdout);
      if (parsed && parsed.length > 0) return parsed;
    }
  } catch {
  }

  if (!paseo.providers?.listUsage) return [];
  try {
    const payload = await Promise.race([
      paseo.providers.listUsage({}),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
    ]);
    if (!payload || !Array.isArray(payload.providers)) return [];
    return payload.providers.map((p) => ({
      sourceId: p.providerId,
      status: normalizeStatus(p.status),
      planLabel: p.planLabel?.trim() || null,
      windows: (p.windows ?? []).map((w) => ({
        id: w.id,
        label: w.label?.trim() || w.id,
        usedPct: typeof w.usedPct === "number" && Number.isFinite(w.usedPct) ? w.usedPct : null,
        remainingPct:
          typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
            ? w.remainingPct
            : null,
        resetsAt: typeof w.resetsAt === "string" && w.resetsAt.trim() ? w.resetsAt.trim() : null,
      })),
      balances: (p.balances ?? []).map((b) => ({
        id: b.id,
        label: b.label?.trim() || b.id,
        remaining:
          typeof b.remaining === "number" && Number.isFinite(b.remaining) ? b.remaining : null,
        unit: b.unit?.trim() || "",
      })),
    }));
  } catch {
    return [];
  }
}
