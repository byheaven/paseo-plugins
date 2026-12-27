import {
  ANTHROPIC_STATUS_COMPONENTS_URL,
  DEFAULT_STATUS_STALE_MS,
  GOOGLE_WORKSPACE_INCIDENTS_URL,
  OPENAI_STATUS_PROXY_URL,
  isStatusFreshAt,
  parseAnthropicComponentsStatus,
  parseGoogleWorkspaceIncidentsStatus,
  parseOpenAiIncidentIoStatus,
  type ProviderServiceStatus,
  type ProviderStatusFamily,
} from "../shared/provider-status";
import type { SmartRouterConfig } from "../shared/settings";

export type ProviderStatusMap = Partial<Record<ProviderStatusFamily, ProviderServiceStatus>>;

const FETCH_TIMEOUT_MS = 8_000;
const MAX_SMALL_FEED_BYTES = 128 * 1024;
const MAX_GOOGLE_FEED_BYTES = 512 * 1024;
const TICK_INTERVAL_MS = 60_000;

async function fetchBoundedJson(
  fetchImpl: typeof fetch,
  url: string,
  maxBytes: number,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;

    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return JSON.parse(new TextDecoder("utf-8").decode(combined));
    }

    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) return null;
    return JSON.parse(text);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function statusStateFingerprint(map: ProviderStatusMap): string {
  const parts: string[] = [];
  for (const fam of ["codex", "claude", "google"] as const) {
    const s = map[fam];
    if (!s || s.severity === "operational") continue;
    parts.push(`${fam}:${s.severity}:${s.affectedComponents.join(",")}:${s.summary ?? ""}`);
  }
  return parts.join("|");
}

export interface ProviderStatusCollectorDeps {
  getConfig: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  staleMs?: number;
}

/**
 * Detached background collector for official component-scoped provider status pages
 * (OpenAI incident.io proxy, Anthropic statuspage.io components, Google Workspace incidents).
 *
 * Guarantees:
 * - Never blocks `agent.create.before` or `agent.open.before` (cache-only reads via `peekFreshStatuses`).
 * - Failed/timed-out/malformed fetches never extend stale TTL and fail silent.
 * - Expired entries (>15 min default) are omitted automatically on read.
 */
export class ProviderStatusCollector {
  private readonly cached: ProviderStatusMap = {};
  private readonly listeners = new Set<() => void>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly staleMs: number;
  private lastAttemptAtMs = 0;
  private lastEmittedFingerprint = "";
  private inFlight: Promise<ProviderStatusMap> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly deps: ProviderStatusCollectorDeps) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.now = deps.now ?? Date.now;
    this.staleMs = deps.staleMs ?? DEFAULT_STATUS_STALE_MS;
  }

  private isEnabled(): boolean {
    if (this.deps.isSettingsUsable && !this.deps.isSettingsUsable()) return false;
    return this.deps.getConfig().policy.providerStatus.enabled !== false;
  }

  private pollIntervalMs(): number {
    const mins = this.deps.getConfig().policy.providerStatus.pollIntervalMinutes;
    return Math.max(2, Number.isFinite(mins) ? mins : 5) * 60_000;
  }

  peekFreshStatuses(nowMs = this.now()): ProviderStatusMap {
    if (!this.isEnabled()) return {};
    const out: ProviderStatusMap = {};
    for (const fam of ["codex", "claude", "google"] as const) {
      const entry = this.cached[fam];
      if (entry && isStatusFreshAt(entry, nowMs, this.staleMs)) {
        out[fam] = entry;
      }
    }
    return out;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitIfChanged(nowMs: number): void {
    const fp = statusStateFingerprint(this.peekFreshStatuses(nowMs));
    if (fp === this.lastEmittedFingerprint) return;
    this.lastEmittedFingerprint = fp;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
      }
    }
  }

  isDueForPoll(nowMs = this.now()): boolean {
    if (!this.isEnabled()) return false;
    if (this.lastAttemptAtMs <= 0) return true;
    return nowMs - this.lastAttemptAtMs >= this.pollIntervalMs();
  }

  start(): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => {
      if (this.disposed) return;
      const nowMs = this.now();
      if (!this.isEnabled()) {
        this.emitIfChanged(nowMs);
        return;
      }
      if (this.isDueForPoll(nowMs)) {
        void this.refresh({ force: false }).catch(() => {});
      } else {
        this.emitIfChanged(nowMs);
      }
    }, TICK_INTERVAL_MS);
    this.timer.unref?.();
    if (this.isEnabled()) {
      this.scheduleBackgroundRefresh(2_000);
    }
  }

  scheduleBackgroundRefresh(delayMs = 200): void {
    if (this.disposed || !this.isEnabled()) return;
    if (this.inFlight || !this.isDueForPoll()) return;
    const t = setTimeout(() => {
      if (!this.disposed && this.isEnabled() && this.isDueForPoll()) {
        void this.refresh({ force: false }).catch(() => {});
      }
    }, Math.max(0, delayMs));
    t.unref?.();
  }

  async refresh(options?: { force?: boolean }): Promise<ProviderStatusMap> {
    if (this.disposed) return {};
    if (!this.isEnabled()) {
      this.emitIfChanged(this.now());
      return {};
    }
    if (!options?.force && !this.isDueForPoll()) {
      return this.peekFreshStatuses();
    }
    if (this.inFlight) return this.inFlight;

    const run = (async () => {
      this.lastAttemptAtMs = this.now();
      const [openaiRaw, anthropicRaw, googleRaw] = await Promise.all([
        fetchBoundedJson(this.fetchImpl, OPENAI_STATUS_PROXY_URL, MAX_SMALL_FEED_BYTES),
        fetchBoundedJson(this.fetchImpl, ANTHROPIC_STATUS_COMPONENTS_URL, MAX_SMALL_FEED_BYTES),
        fetchBoundedJson(this.fetchImpl, GOOGLE_WORKSPACE_INCIDENTS_URL, MAX_GOOGLE_FEED_BYTES),
      ]);
      if (this.disposed) return {};

      const observedAtIso = new Date(this.now()).toISOString();
      const parsedCodex = openaiRaw !== null ? parseOpenAiIncidentIoStatus(openaiRaw, observedAtIso) : null;
      const parsedClaude =
        anthropicRaw !== null ? parseAnthropicComponentsStatus(anthropicRaw, observedAtIso) : null;
      const parsedGoogle =
        googleRaw !== null ? parseGoogleWorkspaceIncidentsStatus(googleRaw, observedAtIso) : null;

      // Never overwrite cached status with a newer timestamp on fetch failure or schema drift:
      // failed feeds simply let prior entries age out at `staleMs`.
      if (parsedCodex) this.cached.codex = parsedCodex;
      if (parsedClaude) this.cached.claude = parsedClaude;
      if (parsedGoogle) this.cached.google = parsedGoogle;

      const nowMs = this.now();
      this.emitIfChanged(nowMs);
      return this.peekFreshStatuses(nowMs);
    })().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });

    this.inFlight = run;
    return run;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.listeners.clear();
  }
}
