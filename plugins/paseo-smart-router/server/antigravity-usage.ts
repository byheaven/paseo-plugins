import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ProviderRuntimeMeta } from "../shared/provider-family";
import type { NormalizedUsageReport, NormalizedUsageWindow } from "../shared/usage-types";
import {
  filterLiveAntigravityWindows,
  normalizeSampledAntigravityWindows,
} from "../shared/antigravity-pool";
import {
  antigravityReader,
  inspectAntigravityIsolatedHome,
  type AntigravityReader,
} from "./engine-profile-probes";
import {
  AGY_APP_DATA_DIR_NAME,
  AGY_CONFLICTING_AUTH_ENV_KEYS,
} from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";

const TTL_MS = 5 * 60_000;
export const ANTIGRAVITY_BUDGET_MS = 7_500;
export const ANTIGRAVITY_RUN_MS = 22_000;
const RETRY_MS = 60_000;
const config = z.object({
  agents: z.object({ providers: z.record(z.string(), z.unknown()).optional() }).optional(),
});
const settings = z.object({ useG1Credits: z.literal(false) }).strict();
const profile = z.object({
  enabled: z.boolean().optional(),
  command: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  extends: z.literal("acp").optional(),
});

export interface AntigravityDemand {
  antigravityProviders?: readonly string[] | "all";
  forceAntigravity?: boolean;
  backgroundAntigravity?: boolean;
}

export interface AntigravityReadMeta {
  probeId: string;
  probeStartedAtMs: number;
  accountKey: string | null;
  freshRead: boolean;
}

interface Sample {
  home: string;
  identity: string | null;
  sampledAt: number;
  probeStartedAtMs: number;
  probeId: string;
  /** Earliest window reset or retry deadline used to schedule proactive background renewal. */
  refreshAt: number;
  /** Hard sample TTL governing overall report & account identity visibility (per-pool resets are filtered at read time). */
  sampleExpires: number;
  report: NormalizedUsageReport;
}

// A command prefix or environment from an arbitrary provider may select a different login.
// Recognize the built-in launch and router-owned profiles without executing configured commands.
async function sameLaunch(meta: ProviderRuntimeMeta, home: string, configPath: string): Promise<boolean> {
  const text = await readFile(configPath, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const providers = config.parse(JSON.parse(text.replace(/^\uFEFF/, ""))).agents?.providers;
  const raw = providers?.[meta.id];
  const entry = profile.parse(raw === undefined && meta.id === "antigravity" ? {} : raw);
  if (entry.enabled === false) return false;
  const env = entry.env ?? {};
  const isolated = meta.isCustomProfile;
  for (const [key, value] of Object.entries(env)) {
    if (key === "PASEO_AGY_SESSION_GUARD" && value === "1") continue;
    if (isolated && key === "AGY_ADC_AUTH" && value === "") continue;
    if (isolated && key === "AGY_CLI_FORCE_FILE_TOKEN_STORAGE" && value === "1") continue;
    return false;
  }
  const command = entry.command?.slice() ?? ["agy", "acp"];
  if (command.shift() !== "agy") return false;
  if (command[0] === "--settings") {
    settings.parse(JSON.parse(command[1] ?? ""));
    command.splice(0, 2);
  }
  if (command.shift() !== "acp") return false;
  if (command[0] === "--disable-telemetry") command.shift();
  if (!isolated) {
    return meta.id === "antigravity" && !entry.extends && !meta.isolatedHomePath &&
      command.length === 0 && !AGY_CONFLICTING_AUTH_ENV_KEYS.some(key => process.env[key]);
  }
  if (!meta.isolatedHomePath || env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1" ||
      command.length !== 4 || command[0] !== "--gemini-dir" ||
      command[1] !== join(meta.isolatedHomePath, ".gemini") ||
      command[2] !== "--app-data-dir" || command[3] !== AGY_APP_DATA_DIR_NAME) return false;
  return (await inspectAntigravityIsolatedHome(meta.isolatedHomePath, home)).hasIsolatedCredentials;
}

function sample(
  sourceId: string,
  home: string,
  identity: string | null,
  windows: NormalizedUsageWindow[],
  sampledAt: number,
  probeStartedAtMs = sampledAt,
  probeId = randomUUID(),
): Sample {
  const normalized = normalizeSampledAntigravityWindows(windows, sampledAt);
  const liveWindows = normalized.windows;
  const available = liveWindows.length > 0;
  const resets = liveWindows.flatMap((w) => (w.resetsAt ? [Date.parse(w.resetsAt)] : []));
  const refreshCap = normalized.droppedAnyPool ? sampledAt + RETRY_MS : sampledAt + TTL_MS;
  const refreshAt = available ? Math.min(refreshCap, ...resets) : sampledAt + RETRY_MS;
  const sampleExpires = available ? sampledAt + TTL_MS : sampledAt + RETRY_MS;
  return {
    home,
    identity,
    sampledAt,
    probeStartedAtMs,
    probeId,
    refreshAt,
    sampleExpires,
    report: {
      sourceId,
      status: available ? "available" : "unavailable",
      planLabel: null,
      authStatus: identity ? "authenticated" : "unknown",
      windows: available ? liveWindows : [],
      balances: [],
      observedAt: new Date(sampledAt).toISOString(),
    },
  };
}

export class AntigravityUsage {
  private readonly samples = new Map<string, Sample>();
  private readonly verifying = new Set<ReadonlySet<string>>();
  private readonly pending = new Map<string, {
    controller: AbortController;
    result: Promise<NormalizedUsageReport | undefined>;
    force: boolean;
  }>();
  private readonly home: string;
  private readonly configPath: string;

  constructor(
    private readonly now: () => number,
    private readonly changed: (
      prev: NormalizedUsageReport | undefined,
      next: NormalizedUsageReport | undefined,
      meta?: AntigravityReadMeta,
    ) => void,
    private readonly reader: AntigravityReader = antigravityReader,
    homeOverride?: string,
  ) {
    this.home = homeOverride ?? homedir();
    this.configPath = join(homeOverride ? join(homeOverride, ".paseo") : resolvePaseoHome(), "config.json");
  }

  invalidate(id?: string): void {
    if (id) {
      this.samples.delete(id);
      this.pending.get(id)?.controller.abort();
      this.pending.delete(id);
    } else {
      this.samples.clear();
      for (const task of this.pending.values()) task.controller.abort();
      this.pending.clear();
    }
  }

  // A failed catalog lookup can discard the old reading, never another caller's refresh.
  onCatalogFailure(ids: readonly string[] | "all"): () => void {
    const before = new Map(this.samples);
    return () => {
      for (const [id, prior] of before) {
        if ((ids === "all" || ids.includes(id)) && !this.pending.has(id) && this.samples.get(id) === prior) {
          this.samples.delete(id);
          this.changed(prior.report, undefined);
        }
      }
    };
  }

  // Hide the old login before the first async catalog lookup, including from concurrent snapshots.
  beginVerification(ids: readonly string[] | "all"): () => void {
    const checked = new Set(ids === "all" ? this.samples.keys() : ids);
    this.verifying.add(checked);
    return () => this.verifying.delete(checked);
  }

  private visible(id: string): boolean {
    if (this.pending.has(id)) return false;
    for (const checked of this.verifying) if (checked.has(id)) return false;
    return true;
  }

  nextRefreshDelay(ids: readonly string[]): number {
    const now = this.now();
    let delay = TTL_MS;
    for (const id of ids) {
      const sample = this.samples.get(id);
      delay = Math.min(delay, sample && sample.sampledAt <= now ? sample.refreshAt - now : RETRY_MS);
    }
    return Math.max(1_000, delay);
  }

  private liveReportAt(s: Sample, now: number): NormalizedUsageReport | null {
    if (!this.visible(s.report.sourceId) || s.sampledAt > now || now >= s.sampleExpires) {
      return null;
    }
    if (s.report.status !== "available") {
      return s.report;
    }
    const liveWindows = filterLiveAntigravityWindows(s.report.windows, now);
    if (liveWindows.length === 0) return null;
    if (liveWindows.length === s.report.windows.length) return s.report;
    return {
      ...s.report,
      windows: liveWindows,
    };
  }

  reports(): NormalizedUsageReport[] {
    const now = this.now();
    const out: NormalizedUsageReport[] = [];
    for (const s of this.samples.values()) {
      const report = this.liveReportAt(s, now);
      if (report) out.push(report);
    }
    return out;
  }

  identity(id: string): string | null {
    const s = this.samples.get(id);
    if (!s) return null;
    const report = this.liveReportAt(s, this.now());
    return report && report.status === "available" ? s.identity : null;
  }

  refresh(
    meta: ProviderRuntimeMeta, force: boolean, background: boolean, budgetMs: number,
  ): Promise<NormalizedUsageReport | undefined> {
    const id = meta.id;
    const inflight = this.pending.get(id);
    if (inflight) {
      inflight.force ||= force;
      return inflight.result;
    }
    const prev = this.samples.get(id);
    const home = meta.isolatedHomePath || this.home;
    const now = this.now();
    if (!force && background && prev?.home === home && prev.sampledAt <= now && now < prev.refreshAt) {
      return Promise.resolve(prev.report);
    }
    const controller = new AbortController();
    const { signal } = controller;
    const unavailable = () => sample(id, home, null, [], this.now());
    const expiresAt = performance.now() + budgetMs;
    const deadline = setTimeout(() => controller.abort(), Math.max(0, budgetMs));
    const stopped = new Promise<Sample>(resolve => {
      signal.addEventListener("abort", () => resolve(unavailable()), { once: true });
    });
    const attempt = (forceRead: boolean) =>
      Promise.race([this.read(meta, home, prev, forceRead, signal), stopped]).catch(unavailable);
    const result = (async () => {
      let next = await attempt(force);
      // A force request can join after the warm read chose to reuse its cached sample.
      if (next === prev && !signal.aborted && this.pending.get(id)?.force) {
        next = await attempt(true);
      }
      clearTimeout(deadline);
      if (this.pending.get(id)?.controller !== controller) return;
      if (signal.aborted || performance.now() >= expiresAt) next = unavailable();
      this.pending.delete(id);
      this.samples.set(id, next);
      if (prev !== next) {
        // A preview may have observed a gap (full expiry or single-pool expiry) even when renewal
        // leaves the percentages unchanged.
        const restored = prev && prev.refreshAt <= next.sampledAt && next.report.status === "available";
        this.changed(restored ? undefined : prev?.report, next.report, {
          probeId: next.probeId,
          probeStartedAtMs: next.probeStartedAtMs,
          accountKey: next.identity,
          freshRead: next.report.status === "available",
        });
      }
      return next.report;
    })();
    this.pending.set(id, { controller, result, force });
    return result;
  }

  private async read(
    meta: ProviderRuntimeMeta, home: string, prev: Sample | undefined, force: boolean, signal: AbortSignal,
  ): Promise<Sample> {
    const unknown = () => sample(meta.id, home, null, [], this.now());
    const now = this.now();
    const warm = !force && prev && prev.home === home && prev.sampledAt <= now && now < prev.refreshAt;
    if (warm && !prev.identity) return prev;
    if (!await sameLaunch(meta, this.home, this.configPath) || signal.aborted) return unknown();
    const identity = await this.reader.identity(home, meta.isCustomProfile, signal);
    if (!identity || signal.aborted) return unknown();
    if (warm && prev.identity === identity && this.now() < prev.refreshAt && !this.pending.get(meta.id)?.force) {
      return await sameLaunch(meta, this.home, this.configPath) ? prev : unknown();
    }
    const probeStartedAtMs = this.now();
    const probeId = randomUUID();
    const windows = await this.reader.usage(home, meta.isCustomProfile, signal);
    if (signal.aborted) return unknown();
    if (!await sameLaunch(meta, this.home, this.configPath) || signal.aborted) return unknown();
    // The zero-turn usage response contains no account ID. Discard a read spanning a login change.
    if (identity !== await this.reader.identity(home, meta.isCustomProfile, signal) || signal.aborted) return unknown();
    return sample(meta.id, home, identity, windows, this.now(), probeStartedAtMs, probeId);
  }
}
