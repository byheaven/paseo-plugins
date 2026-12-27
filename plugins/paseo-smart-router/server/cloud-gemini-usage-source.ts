import {
  toneFromUsedPct,
  unavailable,
  type UsageAccount,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import {
  CLOUD_GEMINI_USAGE_SOURCE_ID,
  type CloudGeminiSnapshot,
  type CloudGeminiUsageCollector,
} from "./cloud-gemini-usage";

const cloudGeminiInputSchema = z.strictObject({
  kind: z.literal("cloud-gemini"),
  observedAt: z.string().max(64),
});

function buildWindows(snap: CloudGeminiSnapshot): UsageWindow[] {
  const windows: UsageWindow[] = [];
  if (snap.weekly) {
    windows.push({
      id: "gemini-web-weekly",
      label: "Gemini Web · Weekly",
      shortLabel: "Web wk",
      summary: true,
      usedPct: snap.weekly.usedPct,
      remainingPct: snap.weekly.remainingPct,
      resetsAt: snap.weekly.resetsAt,
      durationSeconds: 7 * 86_400,
      tone: toneFromUsedPct(snap.weekly.usedPct),
    });
  }
  if (snap.fiveHourly) {
    windows.push({
      id: "gemini-web-5h",
      label: "Gemini Web · 5h",
      shortLabel: "Web 5h",
      summary: false,
      usedPct: snap.fiveHourly.usedPct,
      remainingPct: snap.fiveHourly.remainingPct,
      resetsAt: snap.fiveHourly.resetsAt,
      durationSeconds: 5 * 3_600,
      tone: toneFromUsedPct(snap.fiveHourly.usedPct),
    });
  }
  return windows;
}

function snapshotToUsageReport(snap: CloudGeminiSnapshot | null): UsageReport {
  if (!snap) {
    return {
      status: "error",
      error: "Cloud Gemini quota is refreshing in the background.",
    };
  }
  if (snap.status === "available") {
    const windows = buildWindows(snap);
    if (windows.length === 0) {
      return {
        status: "error",
        error: "Cloud Gemini returned no active quota windows.",
      };
    }
    return {
      status: "available",
      ...(snap.planLabel ? { planLabel: snap.planLabel } : {}),
      observedAt: snap.observedAt,
      windows,
    };
  }
  if (snap.status === "unauthenticated") {
    return unavailable({
      kind: "no_quota",
      detail: snap.errorMessage ?? "Sign in to gemini.google.com/usage in Chrome.",
    });
  }
  if (snap.status === "chrome_not_running" || snap.status === "invalid_profile") {
    return unavailable({
      kind: "no_quota",
      detail: snap.errorMessage ?? "Configured Chrome profile is not running.",
    });
  }
  return {
    status: "error",
    error: snap.errorMessage ?? "Cloud Gemini quota is temporarily unavailable.",
  };
}

/**
 * Non-blocking automatic Paseo sidebar UsageSource for Cloud Gemini (`gemini.google.com/usage`).
 * Reads strictly from `CloudGeminiUsageCollector`'s in-memory cache and triggers detached
 * background refreshes so `paseo usage ls` and `agent.create.before` can never stall or deadlock.
 */
export function createCloudGeminiUsageSource(params: {
  collector: CloudGeminiUsageCollector;
  ensureSettingsReady?: () => Promise<boolean>;
}): UsageSourceRegistration {
  const { collector, ensureSettingsReady } = params;

  const isEligible = async (): Promise<boolean> => {
    if (ensureSettingsReady) {
      const ready = await ensureSettingsReady().catch(() => false);
      if (!ready) return false;
    }
    return collector.isEnabled();
  };

  return {
    id: CLOUD_GEMINI_USAGE_SOURCE_ID,
    label: "Gemini Web",
    icon: "assets/gemini-icon.svg",
    input: cloudGeminiInputSchema,
    refresh: "automatic",
    cacheTtlMs: 60_000,

    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      if (scope.kind !== "global") return [];
      if (!(await isEligible())) return [];

      collector.scheduleBackgroundRefresh(100);
      const cached = collector.peekSnapshot();
      return [
        {
          key: "default",
          label: cached?.planLabel ? `Cloud · ${cached.planLabel}` : "Cloud",
          harness: "Gemini Web",
          input: {
            kind: "cloud-gemini",
            observedAt: cached?.observedAt ?? "",
          },
        },
      ];
    },

    async fetch(value: unknown): Promise<UsageReport> {
      cloudGeminiInputSchema.parse(value);
      if (!(await isEligible())) {
        return unavailable({
          kind: "no_quota",
          detail: "Cloud Gemini usage tracking is disabled on this host.",
        });
      }

      collector.scheduleBackgroundRefresh(100);
      return snapshotToUsageReport(collector.peekSnapshot());
    },
  };
}
