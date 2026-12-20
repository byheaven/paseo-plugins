/**
 * Automatic non-blocking sidebar usage source for Paseo's built-in official `antigravity`
 * provider. Reads exclusively from Smart Router's existing 5-minute `AntigravityUsage` cache
 * (`agy usage --json` + `agy login --status` under the fail-closed no-browser guardrail)
 * without blocking global `paseo usage ls --json` queries, without adding extra `agy` CLI
 * polling outside active Antigravity routes, and without invoking Paseo's built-in manual
 * `agy -p /usage` command (which launches the desktop OAuth browser on auth failure).
 *
 * Remove once upstream Paseo switches `antigravity` to `refresh: "automatic"` using a
 * non-interactive quota command that never opens a desktop browser on auth failure.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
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
  isFamilyDisabled,
  type ProviderBaseFamily,
} from "../shared/provider-family";
import type { NormalizedUsageReport, NormalizedUsageWindow } from "../shared/usage-types";
import { resolvePaseoHome } from "./paths";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

export const ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID = "smart-router-antigravity";
export const ANTIGRAVITY_SIDEBAR_CACHE_TTL_MS = 5_000;
const HOST_SNAPSHOT_BOUNDED_WAIT_MS = 100;

const officialAntigravityInputSchema = z.strictObject({
  kind: z.literal("official-antigravity"),
  account: z.string().min(1).max(32),
  observedAt: z.string().max(64),
});

const localConfigSchema = z.object({
  pluginsEnabled: z.boolean().nullish(),
  plugins: z.record(z.string(), z.unknown()).nullish(),
  daemon: z
    .object({
      usage: z.object({ enabled: z.boolean().nullish() }).nullish(),
    })
    .nullish(),
  agents: z
    .object({
      providers: z.record(z.string(), z.unknown()).nullish(),
    })
    .nullish(),
});

export type LocalAntigravityEligibility = "enabled" | "disabled" | "unreadable";

export async function readLocalAntigravitySidebarEligibility(
  paseoHome = resolvePaseoHome(),
): Promise<LocalAntigravityEligibility> {
  let raw: string;
  try {
    raw = await readFile(join(paseoHome, "config.json"), "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return "enabled";
    }
    return "unreadable";
  }
  try {
    const parsed = localConfigSchema.safeParse(JSON.parse(raw.replace(/^\uFEFF/u, "")));
    if (!parsed.success) return "unreadable";
    if (parsed.data.pluginsEnabled === false) return "disabled";
    if (parsed.data.daemon?.usage?.enabled === false) return "disabled";
    const legacyPlugin = parsed.data.plugins?.["better-paseo-antigravity"];
    if (
      legacyPlugin &&
      typeof legacyPlugin === "object" &&
      !Array.isArray(legacyPlugin) &&
      (legacyPlugin as { enabled?: unknown }).enabled === true
    ) {
      return "disabled";
    }
    const agyProvider = parsed.data.agents?.providers?.antigravity;
    if (
      agyProvider &&
      typeof agyProvider === "object" &&
      !Array.isArray(agyProvider) &&
      (agyProvider as { enabled?: unknown }).enabled === false
    ) {
      return "disabled";
    }
    return "enabled";
  } catch {
    return "unreadable";
  }
}

const WINDOW_PRESENTATION: Readonly<
  Record<string, { label: string; shortLabel: string; summary: boolean; durationSeconds: number }>
> = {
  "gemini-weekly": {
    label: "Gemini · Weekly",
    shortLabel: "Gemini wk",
    summary: true,
    durationSeconds: 7 * 86_400,
  },
  "gemini-5h": {
    label: "Gemini · 5h",
    shortLabel: "Gemini 5h",
    summary: false,
    durationSeconds: 5 * 3_600,
  },
  "3p-weekly": {
    label: "Claude and GPT · Weekly",
    shortLabel: "Claude and GPT wk",
    summary: true,
    durationSeconds: 7 * 86_400,
  },
  "3p-5h": {
    label: "Claude and GPT · 5h",
    shortLabel: "Claude and GPT 5h",
    summary: false,
    durationSeconds: 5 * 3_600,
  },
};

function formatSidebarWindows(windows: readonly NormalizedUsageWindow[]): UsageWindow[] {
  return windows.map((w) => {
    const usedPct =
      typeof w.usedPct === "number" && Number.isFinite(w.usedPct)
        ? w.usedPct
        : typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
          ? 100 - w.remainingPct
          : null;
    const remainingPct =
      typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
        ? w.remainingPct
        : usedPct !== null
          ? Math.max(0, 100 - usedPct)
          : null;
    const spec = WINDOW_PRESENTATION[w.id];
    const durationSeconds =
      typeof w.durationSeconds === "number" && w.durationSeconds > 0
        ? w.durationSeconds
        : spec?.durationSeconds;
    const entry: UsageWindow = {
      id: w.id,
      label: spec?.label ?? w.label,
      usedPct,
      remainingPct,
      resetsAt: w.resetsAt ?? null,
      tone: toneFromUsedPct(usedPct),
    };
    if (spec?.shortLabel) entry.shortLabel = spec.shortLabel;
    if (spec?.summary) entry.summary = true;
    if (durationSeconds !== undefined) entry.durationSeconds = durationSeconds;
    return entry;
  });
}

function buildAvailableReport(cached: NormalizedUsageReport): UsageReport {
  return {
    status: "available",
    ...(cached.observedAt ? { observedAt: cached.observedAt } : {}),
    windows: formatSidebarWindows(cached.windows),
  };
}

function ephemeralAccountTag(identity: string | null): string {
  return identity ? identity.slice(0, 16) : "unverified";
}

export interface AntigravitySidebarUsageSourceOptions {
  usageCache: SmartRouterUsageCache;
  getDisabledFamilies: () => readonly ProviderBaseFamily[] | ReadonlySet<ProviderBaseFamily>;
  getPaseo: () => Paseo | null;
  ensureSettingsReady?: () => Promise<boolean>;
  isSettingsUsable?: () => boolean;
  hasActiveAntigravityDemand?: () => boolean;
  paseoHomeOverride?: string;
}

export function createAntigravitySidebarUsageSource(
  options: AntigravitySidebarUsageSourceOptions,
): UsageSourceRegistration {
  const {
    usageCache,
    getDisabledFamilies,
    getPaseo,
    ensureSettingsReady,
    isSettingsUsable,
    hasActiveAntigravityDemand,
  } = options;

  type SnapshotLikeEntry = {
    provider?: string;
    id?: string;
    enabled?: boolean;
    available?: boolean;
    status?: string;
  };

  const readDirectSnapshotIfFast = async (paseo: Paseo) => {
    const snapFn = (paseo.providers as { snapshot?: () => Promise<unknown> } | undefined)?.snapshot;
    if (typeof snapFn !== "function") return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snap = (await Promise.race([
        snapFn.call(paseo.providers).catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), HOST_SNAPSHOT_BOUNDED_WAIT_MS);
        }),
      ])) as { entries?: SnapshotLikeEntry[]; providers?: SnapshotLikeEntry[] } | null;
      const list = Array.isArray(snap?.entries)
        ? snap.entries
        : Array.isArray(snap?.providers)
          ? snap.providers
          : null;
      if (!list) return null;
      const availableProviders = new Set<string>();
      const loadingProviders = new Set<string>();
      const disabledProviders = new Set<string>();
      for (const entry of list) {
        const id = (entry.provider ?? entry.id ?? "").trim();
        if (!id) continue;
        if (entry.enabled === false) {
          disabledProviders.add(id);
          continue;
        }
        if (entry.available === true || entry.status === "ready" || entry.status === "available") {
          availableProviders.add(id);
        } else if (entry.status === "loading") {
          loadingProviders.add(id);
        }
      }
      return {
        snapshotLoaded: true,
        availableProviders,
        loadingProviders,
        disabledProviders,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const ensureTrustedHostProviders = async (): Promise<{
    snapshotLoaded: boolean;
    availableProviders: ReadonlySet<string>;
    loadingProviders: ReadonlySet<string>;
    disabledProviders: ReadonlySet<string>;
  }> => {
    let hostProviders = usageCache.peekHostProviders();
    if (!hostProviders.snapshotLoaded || usageCache.isHostProvidersStale()) {
      const paseo = getPaseo();
      if (paseo) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            usageCache.getHostProviders(paseo).catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, HOST_SNAPSHOT_BOUNDED_WAIT_MS);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        hostProviders = usageCache.peekHostProviders();
        if (!hostProviders.snapshotLoaded) {
          // `getHostProviders` can wait up to 3.5s on unrelated providers' `waitForReady()` during
          // cold start; fall back to a bounded in-memory `providers.snapshot()` read so unrelated
          // loading providers neither stall discovery nor poison Paseo's 60s discovery cache.
          const direct = await readDirectSnapshotIfFast(paseo);
          if (direct) return direct;
        }
      }
    }
    return {
      snapshotLoaded: hostProviders.snapshotLoaded,
      availableProviders: hostProviders.availableProviders,
      loadingProviders: new Set<string>(),
      disabledProviders: hostProviders.disabledProviders,
    };
  };

  const checkEligibility = async (): Promise<boolean> => {
    if (ensureSettingsReady) {
      const ready = await ensureSettingsReady().catch(() => false);
      if (!ready) return false;
    }
    if (isSettingsUsable && !isSettingsUsable()) {
      return false;
    }
    if (isFamilyDisabled("better-paseo-antigravity", getDisabledFamilies())) {
      return false;
    }
    const localEligibility = await readLocalAntigravitySidebarEligibility(options.paseoHomeOverride);
    if (localEligibility !== "enabled") {
      return false;
    }
    const hostProviders = await ensureTrustedHostProviders();
    // Fail closed until host provider availability is actually verified so cold-start discovery
    // cannot leak duplicate cards or bypass disabled official/legacy provider states.
    if (!hostProviders.snapshotLoaded) {
      return false;
    }
    const hasActiveDemand = !hasActiveAntigravityDemand || hasActiveAntigravityDemand();
    const officialReady =
      !hostProviders.disabledProviders.has("antigravity") &&
      (hostProviders.availableProviders.has("antigravity") ||
        (hasActiveDemand && hostProviders.loadingProviders.has("antigravity")));
    if (!officialReady) {
      return false;
    }
    if (
      (hostProviders.availableProviders.has("better-paseo-antigravity") ||
        hostProviders.loadingProviders.has("better-paseo-antigravity")) &&
      !hostProviders.disabledProviders.has("better-paseo-antigravity")
    ) {
      return false;
    }
    if (!hasActiveDemand) {
      const cached = usageCache.peekOfficialAntigravityUsage();
      if (!cached || cached.status !== "available" || cached.windows.length === 0) {
        return false;
      }
    }
    return true;
  };

  return {
    id: ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID,
    label: "Antigravity",
    icon: "assets/antigravity-icon.svg",
    input: officialAntigravityInputSchema,
    refresh: "automatic",
    cacheTtlMs: ANTIGRAVITY_SIDEBAR_CACHE_TTL_MS,

    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      if (scope.kind !== "global") return [];
      if (!(await checkEligibility())) return [];

      // Trigger non-blocking background renewal only for already-authorized active routes.
      void usageCache.scheduleAntigravityRefresh(getPaseo());

      const cached = usageCache.peekOfficialAntigravityUsage();
      const identity = usageCache.getSlotResolvedAccountId("antigravity");
      const hasVerifiedAvailable =
        Boolean(identity) && cached?.status === "available" && cached.windows.length > 0;
      const account = hasVerifiedAvailable ? ephemeralAccountTag(identity) : "unverified";
      const observedAt = hasVerifiedAvailable ? (cached!.observedAt ?? "") : "";

      return [
        {
          key: "official",
          label: "Auto",
          harness: "Antigravity",
          provider: "antigravity",
          // Key cache identity by process-ephemeral account HMAC + sample timestamp so Paseo's
          // UsageSourceRegistry immediately purges prior-account snapshots on switch/logout.
          input: { kind: "official-antigravity", account, observedAt },
        },
      ];
    },

    async fetch(value: unknown): Promise<UsageReport> {
      const parsedInput = officialAntigravityInputSchema.parse(value);
      if (!(await checkEligibility())) {
        return unavailable({
          kind: "no_quota",
          detail: "Antigravity is disabled on this host.",
        });
      }

      // Kick existing authorized background sampler without blocking global `paseo usage ls`.
      void usageCache.scheduleAntigravityRefresh(getPaseo());

      const cached = usageCache.peekOfficialAntigravityUsage();
      const identity = usageCache.getSlotResolvedAccountId("antigravity");

      // Both `cached` and `identity` come atomically from `AntigravityUsage`'s latest verified
      // sample (checked before and after reading usage). Returning a fresh verified sample right
      // away updates Paseo even inside its 60s discovery cache window, while returning an error
      // without `retryAt` prevents Paseo's 30-minute transient-backoff grace window from
      // retaining a prior account's quota on failure or account switch.
      if (cached && cached.status === "available" && cached.windows.length > 0 && identity) {
        return buildAvailableReport(cached);
      }

      if (parsedInput.account !== "unverified") {
        return {
          status: "error",
          error: "Antigravity account changed; awaiting refreshed quota.",
        };
      }

      return {
        status: "error",
        error: "Antigravity quota is temporarily unavailable. Check agy sign-in or active routes.",
      };
    },
  };
}
