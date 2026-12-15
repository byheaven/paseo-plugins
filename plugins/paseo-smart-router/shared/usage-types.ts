import { z } from "zod";

export const normalizedUsageWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  usedPct: z.number().nullable(),
  remainingPct: z.number().nullable(),
  resetsAt: z.string().nullable(),
  durationSeconds: z.number().nullable().optional(),
});

export type NormalizedUsageWindow = z.output<typeof normalizedUsageWindowSchema>;

export const normalizedUsageBalanceSchema = z.object({
  id: z.string(),
  label: z.string(),
  remaining: z.number().nullable(),
  unit: z.string(),
});

export type NormalizedUsageBalance = z.output<typeof normalizedUsageBalanceSchema>;

export const normalizedUsageReportSchema = z.object({
  sourceId: z.string(),
  status: z.enum(["available", "unavailable", "error"]),
  planLabel: z.string().nullable(),
  accountLabel: z.string().nullable().optional(),
  authStatus: z.enum(["authenticated", "unauthenticated", "unknown"]).optional(),
  billingHint: z.enum(["subscription", "metered"]).optional(),
  hasUnknownCredits: z.boolean().optional(),
  windows: z.array(normalizedUsageWindowSchema),
  balances: z.array(normalizedUsageBalanceSchema),
});

export type NormalizedUsageReport = z.output<typeof normalizedUsageReportSchema>;

export function isAntigravityProvider(provider: string): boolean {
  const lower = provider.trim().toLowerCase();
  return (
    lower === "better-paseo-antigravity" ||
    lower.startsWith("better-paseo-antigravity-") ||
    lower === "antigravity" ||
    lower.startsWith("antigravity-")
  );
}

export function isPartnerModel(model: string | null | undefined): boolean {
  if (!model) return false;
  return /(?:claude|opus|sonnet|haiku|gpt|o1|o3|o4|openai)/i.test(model);
}

export function isProtectedPaidCreditsReport(report: NormalizedUsageReport): boolean {
  if (report.planLabel && /\bfree\b/i.test(report.planLabel)) return true;
  if (report.hasUnknownCredits === true) return true;
  if (report.windows.some((w) => w.id === "2592000s")) return true;
  return report.balances.some(
    (b) =>
      b.unit.toLowerCase() === "credits" &&
      (b.remaining === null || (typeof b.remaining === "number" && b.remaining > 0)),
  );
}
