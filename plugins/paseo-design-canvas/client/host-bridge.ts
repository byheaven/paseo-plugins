import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginHostNavigationActions } from "@getpaseo/plugin/client";
import type { DesignCoverSource, DesignVersionSource } from "../shared/home-aggregate";
import {
  type DesignVersion,
  getCover,
  getCoverImage,
  listDesignVersions,
  listHome,
  markDesignSeen,
  refreshHomeRemote,
  restoreDesignVersion,
  updateHomeDesignState,
} from "../shared/rpc";
import type { KeptCover } from "./offline-covers";
import { openDesignFromHome } from "./open";

export type ListHomeOutput = RpcOutput<typeof listHome>;
export type RefreshHomeRemoteInput = RpcInput<typeof refreshHomeRemote>;
export type RefreshHomeRemoteOutput = RpcOutput<typeof refreshHomeRemote>;
export type UpdateHomeDesignStateInput = RpcInput<typeof updateHomeDesignState>;
export type UpdateHomeDesignStateOutput = RpcOutput<typeof updateHomeDesignState>;
export type GetCoverInput = RpcInput<typeof getCover>;
export type GetCoverOutput = RpcOutput<typeof getCover>;
export type GetCoverImageInput = RpcInput<typeof getCoverImage>;
export type GetCoverImageOutput = RpcOutput<typeof getCoverImage>;

export interface CrossHostOpenInput {
  /** This and `compact` are for a computer whose plugin still opens designs beside their chat. */
  readonly navigation: PluginHostNavigationActions | undefined;
  readonly source: "local" | "remote";
  readonly repositoryId?: string | null;
  readonly designId?: string | null;
  readonly remoteCommit?: string | null;
  readonly remoteContentDigest?: string | null;
  readonly workspaceId: string | null;
  readonly storageKey: string | null;
  readonly slug: string;
  readonly compact?: boolean;
}

export type DesignLocator = RpcInput<typeof listDesignVersions>;

interface HostDesignBridgeBundle {
  readonly registration: number;
  label: string;
  readonly listHome: () => Promise<ListHomeOutput>;
  readonly refreshHomeRemote: (input: RefreshHomeRemoteInput) => Promise<RefreshHomeRemoteOutput>;
  readonly updateHomeDesignState: (input: UpdateHomeDesignStateInput) => Promise<UpdateHomeDesignStateOutput>;
  readonly getCover: (input: GetCoverInput) => Promise<GetCoverOutput>;
  readonly getCoverImage: (input: GetCoverImageInput) => Promise<GetCoverImageOutput>;
  /** Missing on a computer whose plugin is older than this feature. */
  readonly listVersions?: (input: DesignLocator) => Promise<RpcOutput<typeof listDesignVersions>>;
  readonly restoreVersion?: (input: DesignLocator & { versionId: string }) => Promise<unknown>;
  readonly markSeen?: (input: DesignLocator) => Promise<unknown>;
  readonly openDesign: (
    serverId: string,
    input: CrossHostOpenInput,
    isCancelled: () => boolean,
  ) => Promise<{ cancelled?: boolean }>;
}

type BridgeChange = "registered" | "disconnected" | "unidentified-changed" | "home-changed";

interface UnidentifiedEntry {
  readonly registration: number;
  readonly retry: () => void;
  failed: boolean;
}

interface SharedDesignBridgeState {
  nextRegistration: number;
  activeOpenOpId: number;
  hosts: Map<string, HostDesignBridgeBundle>;
  pendingRegistrations: Set<number>;
  pendingWaiters: Set<() => void>;
  unidentified: Map<number, UnidentifiedEntry>;
  hostWaiters: Map<string, Set<(bundle: HostDesignBridgeBundle) => void>>;
  changeListeners: Set<(event: { type: BridgeChange; serverId: string }) => void>;
}

const BRIDGE_KEY = Symbol.for("paseo-design-canvas.host-bridge.v1");
const IDENTITY_DEADLINE_MS = 1_500;
const IDENTITY_RETRY_BACKOFF_MS = [500, 1_500, 4_000] as const;
const DEFAULT_PENDING_SETTLE_MS = 800;
const DEFAULT_LIST_HOME_TIMEOUT_MS = 8_000;
const DEFAULT_REMOTE_REFRESH_TIMEOUT_MS = 60_000;
const DEFAULT_MUTATION_TIMEOUT_MS = 10_000;
const DEFAULT_COVER_TIMEOUT_MS = 8_000;
const DEFAULT_COVER_IMAGE_TIMEOUT_MS = 15_000;
const DEFAULT_OPEN_TIMEOUT_MS = 20_000;

const sharedGlobal = globalThis as typeof globalThis & {
  [BRIDGE_KEY]?: Partial<SharedDesignBridgeState>;
};

function getSharedBridge(): SharedDesignBridgeState {
  if (!sharedGlobal[BRIDGE_KEY]) {
    sharedGlobal[BRIDGE_KEY] = {};
  }
  const raw = sharedGlobal[BRIDGE_KEY]!;
  if (typeof raw.nextRegistration !== "number") raw.nextRegistration = 0;
  if (typeof raw.activeOpenOpId !== "number") raw.activeOpenOpId = 0;
  if (!raw.hosts) raw.hosts = new Map();
  if (!raw.pendingRegistrations) raw.pendingRegistrations = new Set();
  if (!raw.pendingWaiters) raw.pendingWaiters = new Set();
  if (!raw.unidentified) raw.unidentified = new Map();
  if (!raw.hostWaiters) raw.hostWaiters = new Map();
  if (!raw.changeListeners) raw.changeListeners = new Set();
  return raw as SharedDesignBridgeState;
}

function isValidServerId(serverId: string | null | undefined): serverId is string {
  return typeof serverId === "string" && serverId.length > 0 && serverId === serverId.trim() && serverId !== "local";
}

function isCurrentBundle(serverId: string, bundle: HostDesignBridgeBundle): boolean {
  return getSharedBridge().hosts.get(serverId) === bundle;
}

function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (timeoutMs <= 0) return Promise.reject(new Error(message));
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function notifyPendingWaitersIfEmpty(state: SharedDesignBridgeState): void {
  if (state.pendingRegistrations.size > 0) return;
  const waiters = [...state.pendingWaiters];
  state.pendingWaiters.clear();
  for (const resolve of waiters) resolve();
}

function notifyHostWaiters(state: SharedDesignBridgeState, serverId: string, bundle: HostDesignBridgeBundle): void {
  const listeners = state.hostWaiters.get(serverId);
  if (!listeners || listeners.size === 0) return;
  state.hostWaiters.delete(serverId);
  for (const resolve of listeners) resolve(bundle);
}

function emitBridgeChange(
  state: SharedDesignBridgeState,
  type: BridgeChange,
  serverId: string,
): void {
  for (const listener of state.changeListeners) {
    try {
      listener({ type, serverId });
    } catch {
      // Never allow one subscriber error to abort peer notifications.
    }
  }
}

export interface ConnectedDesignHostBridge {
  readonly registration: number;
  readonly ensureHost: (serverId: string, label?: string) => boolean;
  /** This computer's designs changed since it was last asked for them. */
  readonly homeChanged: () => void;
  readonly disconnect: () => void;
}

/**
 * Registers one host installation of `paseo-design-canvas` into the shared multi-host RPC bridge.
 * Each installation owns a monotonic `registration` ID so hot-reloads and late cleanups never
 * clobber newer registrations, and transient startup `hosts.list()` failures retry with bounded
 * backoff rather than permanently dropping the host.
 */
export function connectDesignHostBridge(client: PluginClientContext): ConnectedDesignHostBridge {
  const state = getSharedBridge();
  state.nextRegistration += 1;
  const registration = state.nextRegistration;

  let hostId: string | null = null;
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let identifyInFlight = false;

  const bundle: HostDesignBridgeBundle = {
    registration,
    label: "",
    listHome: () => client.rpc(listHome, {}),
    refreshHomeRemote: (input) => client.rpc(refreshHomeRemote, input),
    updateHomeDesignState: (input) => client.rpc(updateHomeDesignState, input),
    getCover: (input) => client.rpc(getCover, input),
    getCoverImage: (input) => client.rpc(getCoverImage, input),
    listVersions: (input) => client.rpc(listDesignVersions, input),
    restoreVersion: (input) => client.rpc(restoreDesignVersion, input),
    markSeen: (input) => client.rpc(markDesignSeen, input),
    openDesign: (serverId, input, isCancelled) =>
      openDesignFromHome({
        client,
        serverId,
        source: input.source,
        repositoryId: input.repositoryId,
        designId: input.designId,
        remoteCommit: input.remoteCommit,
        remoteContentDigest: input.remoteContentDigest,
        workspaceId: input.workspaceId,
        storageKey: input.storageKey,
        slug: input.slug,
        isCancelled,
      }),
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  state.pendingRegistrations.add(registration);
  const finishPending = () => {
    clearTimeout(deadlineTimer);
    state.pendingRegistrations.delete(registration);
    notifyPendingWaitersIfEmpty(state);
  };
  const deadlineTimer = setTimeout(finishPending, IDENTITY_DEADLINE_MS);

  const unidentifiedEntry: UnidentifiedEntry = {
    registration,
    failed: false,
    retry: () => {
      if (disposed || hostId !== null) return;
      retryAttempt = 0;
      clearRetryTimer();
      void identifyInstallation();
    },
  };
  state.unidentified.set(registration, unidentifiedEntry);

  const registerHost = (resolvedId: string, resolvedLabel?: string): boolean => {
    if (disposed || !isValidServerId(resolvedId)) return false;
    const trimmedLabel = resolvedLabel?.trim() || "";
    if (hostId) {
      if (hostId === resolvedId && state.hosts.get(resolvedId) === bundle) {
        if (trimmedLabel) bundle.label = trimmedLabel;
        return true;
      }
      return false;
    }
    const existing = state.hosts.get(resolvedId);
    if (existing && existing.registration > registration) {
      clearRetryTimer();
      state.unidentified.delete(registration);
      finishPending();
      return false;
    }
    hostId = resolvedId;
    clearRetryTimer();
    const wasFailed = unidentifiedEntry.failed;
    state.unidentified.delete(registration);
    if (trimmedLabel) bundle.label = trimmedLabel;
    state.hosts.set(resolvedId, bundle);
    finishPending();
    notifyHostWaiters(state, resolvedId, bundle);
    emitBridgeChange(state, "registered", resolvedId);
    if (wasFailed) emitBridgeChange(state, "unidentified-changed", resolvedId);
    return true;
  };

  async function identifyInstallation() {
    if (disposed || hostId !== null || identifyInFlight) return;
    identifyInFlight = true;
    try {
      const directory = await client.paseo.hosts.list();
      const self = directory?.self;
      if (self && isValidServerId(self.serverId)) {
        registerHost(self.serverId, self.label);
        return;
      }
    } catch {
      // Transient startup failure; schedule bounded backoff retry and allow manual retry.
    } finally {
      identifyInFlight = false;
    }

    if (disposed || hostId !== null) return;
    const delay = IDENTITY_RETRY_BACKOFF_MS[retryAttempt];
    if (delay !== undefined) {
      retryAttempt += 1;
      clearRetryTimer();
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void identifyInstallation();
      }, delay);
      finishPending();
      return;
    }
    if (!unidentifiedEntry.failed) {
      unidentifiedEntry.failed = true;
      emitBridgeChange(state, "unidentified-changed", "");
    }
    finishPending();
  }

  void identifyInstallation();

  return {
    registration,
    ensureHost: (serverId: string, label?: string) => registerHost(serverId, label),
    homeChanged: () => {
      if (hostId && state.hosts.get(hostId) === bundle) emitBridgeChange(state, "home-changed", hostId);
    },
    disconnect: () => {
      if (disposed) return;
      disposed = true;
      clearRetryTimer();
      const hadFailed = unidentifiedEntry.failed;
      state.unidentified.delete(registration);
      finishPending();
      if (hostId && state.hosts.get(hostId) === bundle) {
        state.hosts.delete(hostId);
        emitBridgeChange(state, "disconnected", hostId);
      } else if (hadFailed) {
        emitBridgeChange(state, "unidentified-changed", "");
      }
    },
  };
}

export function subscribeHostBridgeChanges(
  listener: (event: { type: BridgeChange; serverId: string }) => void,
): () => void {
  const state = getSharedBridge();
  state.changeListeners.add(listener);
  return () => {
    state.changeListeners.delete(listener);
  };
}

export function getRegisteredDesignHostIds(): string[] {
  return [...getSharedBridge().hosts.keys()].sort();
}

export function hasRegisteredDesignHost(serverId: string): boolean {
  return isValidServerId(serverId) && getSharedBridge().hosts.has(serverId);
}

export function hasPendingDesignRegistrations(): boolean {
  return getSharedBridge().pendingRegistrations.size > 0;
}

export function getFailedUnidentifiedInstallationCount(): number {
  let count = 0;
  for (const entry of getSharedBridge().unidentified.values()) {
    if (entry.failed) count += 1;
  }
  return count;
}

export function retryUnidentifiedInstallations(): void {
  for (const entry of getSharedBridge().unidentified.values()) {
    entry.retry();
  }
}

export function getRegisteredDesignHostLabel(serverId: string): string | null {
  return getSharedBridge().hosts.get(serverId)?.label || null;
}

/**
 * Waits briefly while newly mounted `paseo-design-canvas` host bundles identify themselves so
 * multi-host initial loads coalesce into one batch. Returns immediately when none are pending;
 * hosts without the plugin installed never enter `pendingRegistrations` and cause zero delay.
 */
export function waitForPendingRegistrations(maxWaitMs = DEFAULT_PENDING_SETTLE_MS): Promise<void> {
  const state = getSharedBridge();
  if (state.pendingRegistrations.size === 0 || maxWaitMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      state.pendingWaiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, maxWaitMs);
    state.pendingWaiters.add(done);
  });
}

function waitForHostBundle(serverId: string, timeoutMs: number): Promise<HostDesignBridgeBundle | null> {
  if (!isValidServerId(serverId)) return Promise.resolve(null);
  const state = getSharedBridge();
  const immediate = state.hosts.get(serverId);
  if (immediate) return Promise.resolve(immediate);
  if (timeoutMs <= 0) return Promise.resolve(null);

  return new Promise<HostDesignBridgeBundle | null>((resolve) => {
    const set = state.hostWaiters.get(serverId) ?? new Set<(b: HostDesignBridgeBundle) => void>();
    const onReady = (bundle: HostDesignBridgeBundle) => {
      clearTimeout(timer);
      resolve(bundle);
    };
    const timer = setTimeout(() => {
      set.delete(onReady);
      if (set.size === 0 && state.hostWaiters.get(serverId) === set) {
        state.hostWaiters.delete(serverId);
      }
      resolve(null);
    }, timeoutMs);
    set.add(onReady);
    state.hostWaiters.set(serverId, set);
  });
}

export async function fetchHomeOnHost(
  serverId: string,
  timeoutMs = DEFAULT_LIST_HOME_TIMEOUT_MS,
): Promise<ListHomeOutput> {
  const bundle = getSharedBridge().hosts.get(serverId);
  if (!bundle) throw new Error(`Design Canvas bridge is not connected for host "${serverId}".`);
  const result = await withBoundedTimeout(bundle.listHome(), timeoutMs, `Host "${serverId}" timed out while listing designs.`);
  if (!isCurrentBundle(serverId, bundle)) {
    throw new Error(`Design Canvas host "${serverId}" reloaded while listing designs.`);
  }
  return result;
}

export async function refreshRemoteOnHost(
  serverId: string,
  input: RefreshHomeRemoteInput,
  timeoutMs = DEFAULT_REMOTE_REFRESH_TIMEOUT_MS,
): Promise<RefreshHomeRemoteOutput> {
  const bundle = getSharedBridge().hosts.get(serverId);
  if (!bundle) throw new Error(`Design Canvas bridge is not connected for host "${serverId}".`);
  return withBoundedTimeout(
    bundle.refreshHomeRemote(input),
    timeoutMs,
    `Host "${serverId}" timed out while syncing remote designs.`,
  );
}

export async function updateHomeDesignStateOnHost(
  serverId: string,
  input: UpdateHomeDesignStateInput,
  timeoutMs = DEFAULT_MUTATION_TIMEOUT_MS,
): Promise<UpdateHomeDesignStateOutput> {
  const bundle = await waitForHostBundle(serverId, 1_500);
  if (!bundle || !isCurrentBundle(serverId, bundle)) {
    throw new Error(`Host "${serverId}" is not reachable right now.`);
  }
  return withBoundedTimeout(
    bundle.updateHomeDesignState(input),
    timeoutMs,
    `Host "${serverId}" timed out while saving design state.`,
  );
}

/** Asks each computer that has this version in turn, until one of them gives a satisfying answer. */
async function firstCover<T>(
  sources: readonly DesignCoverSource[],
  load: (bundle: HostDesignBridgeBundle, request: DesignCoverSource["request"]) => Promise<T>,
  isBest: (result: T) => boolean,
  timeoutMs: number,
): Promise<T | null> {
  let fallback: T | null = null;
  let failure: unknown;
  for (const { serverId, request } of sources) {
    const bundle = getSharedBridge().hosts.get(serverId);
    if (!bundle) continue;
    try {
      const result = await withBoundedTimeout(
        load(bundle, request),
        timeoutMs,
        `Host "${serverId}" timed out while loading a cover.`,
      );
      if (isBest(result)) return result;
      fallback ??= result;
    } catch (error) {
      failure = error;
    }
  }
  if (!fallback && failure) throw failure;
  return fallback;
}

export function getCoverFrom(sources: readonly DesignCoverSource[]): Promise<GetCoverOutput | null> {
  return firstCover(sources, ({ getCover }, request) => getCover(request), ({ cover }) => cover !== null, DEFAULT_COVER_TIMEOUT_MS);
}

/** An image is best; a computer without a browser answers with a page instead. */
export function getCoverImageFrom(sources: readonly DesignCoverSource[]): Promise<GetCoverImageOutput | null> {
  return firstCover(
    sources,
    ({ getCoverImage }, request) => getCoverImage(request),
    ({ dataUrl }) => dataUrl !== null,
    DEFAULT_COVER_IMAGE_TIMEOUT_MS,
  );
}

/** A picture small enough to keep on this device, for when the design's computers are away. */
export async function getSmallCoverFrom(sources: readonly DesignCoverSource[]): Promise<KeptCover | null> {
  const cover = await firstCover(
    sources,
    ({ getCoverImage }, request) => getCoverImage({ ...request, small: true }),
    ({ dataUrl }) => dataUrl !== null,
    DEFAULT_COVER_IMAGE_TIMEOUT_MS,
  );
  return cover?.dataUrl ? { dataUrl: cover.dataUrl, pageWidth: cover.pageWidth ?? null } : null;
}

/** Only takes a dot off; a computer that is away shows it once more. */
export async function markSeenOnHost(serverId: string, design: DesignLocator): Promise<void> {
  await getSharedBridge().hosts.get(serverId)?.markSeen?.(design).catch(() => {});
}

function reachableBundle(serverId: string): HostDesignBridgeBundle {
  const bundle = getSharedBridge().hosts.get(serverId);
  if (!bundle) throw new Error(`Host "${serverId}" is not reachable right now.`);
  return bundle;
}

export interface DesignVersionOnHost extends DesignVersion {
  readonly source: DesignVersionSource;
}

/**
 * The first computer's own version, the older ones from every computer that has the design, each once, and the
 * computers that did not answer.
 */
export async function listVersionsFrom(
  sources: readonly DesignVersionSource[],
  currentDigest: string | null,
): Promise<{ current: DesignVersionOnHost | null; versions: DesignVersionOnHost[]; missing: string[] }> {
  const missing: string[] = [];
  const answers = await Promise.all(
    sources.map(async (source) => {
      try {
        const answer = getSharedBridge().hosts.get(source.serverId)?.listVersions?.(source.design);
        if (!answer) throw new Error("not available");
        const { current, versions } = await withBoundedTimeout(answer, DEFAULT_LIST_HOME_TIMEOUT_MS, "timed out");
        return [current, ...versions].map((version) => ({ ...version, source }));
      } catch {
        missing.push(source.hostLabel);
        return [];
      }
    }),
  );
  const current = answers[0]?.[0] ?? null;
  const seen = new Set<string>();
  if (currentDigest) seen.add(currentDigest.slice(0, 16));
  if (current?.digest) seen.add(current.digest.slice(0, 16));
  const all = answers.flat().sort((a, b) => b.editedAt - a.editedAt);
  // Only the computer a chat ran on knows that it made a version.
  const madeBy = new Map(all.flatMap((version) => (version.madeBy ? [[version.digest, version.madeBy]] : [])));
  const named = (version: DesignVersionOnHost) => ({ ...version, madeBy: madeBy.get(version.digest) });
  const isUnrestorableFolderId = (id: string) => id.startsWith("folder:") && !id.split(":")[2];
  const isMutableFolderId = (id: string) => id.startsWith("folder:");
  const sameFullContent = (a: DesignVersionOnHost, b: DesignVersionOnHost): boolean => {
    const aFull = a.contentDigest ?? (a.id.startsWith("folder:") ? a.id.split(":")[2] || null : null);
    const bFull = b.contentDigest ?? (b.id.startsWith("folder:") ? b.id.split(":")[2] || null : null);
    return Boolean(aFull && bFull && aFull === bFull);
  };
  const byDigest = new Map<string, DesignVersionOnHost>();
  for (const entry of all) {
    if (seen.has(entry.digest) || isUnrestorableFolderId(entry.id)) continue;
    const prev = byDigest.get(entry.digest);
    if (!prev) {
      byDigest.set(entry.digest, entry);
    } else if (isMutableFolderId(prev.id) && !isMutableFolderId(entry.id) && sameFullContent(prev, entry)) {
      // Prefer durable kept/pushed snapshots over a peer's live working folder only when full
      // content (including comments) matches, preserving newest editedAt ordering.
      byDigest.set(entry.digest, { ...entry, editedAt: prev.editedAt });
    }
  }
  const versions = [...byDigest.values()].map(named);
  return { current: current && named(current), versions, missing };
}

/** Restores a version on the computer that has it; being the latest edit then makes it current everywhere. */
export async function restoreVersion({ source, id }: DesignVersionOnHost): Promise<void> {
  const restore = reachableBundle(source.serverId).restoreVersion;
  if (!restore) throw new Error(`Host "${source.hostLabel}" is not reachable right now.`);
  await restore({ ...source.design, versionId: id });
}

export async function openDesignOnHost(
  serverId: string,
  input: CrossHostOpenInput,
  timeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
): Promise<{ cancelled?: boolean }> {
  const state = getSharedBridge();
  const bundle = await waitForHostBundle(serverId, 1_500);
  if (!bundle || !isCurrentBundle(serverId, bundle)) {
    throw new Error(`Host "${serverId}" is not reachable right now.`);
  }
  state.activeOpenOpId += 1;
  const opId = state.activeOpenOpId;
  let timedOut = false;
  const isCancelled = () => timedOut || state.activeOpenOpId !== opId || !isCurrentBundle(serverId, bundle);

  try {
    return await withBoundedTimeout(
      bundle.openDesign(serverId, input, isCancelled),
      timeoutMs,
      `Timed out opening design on host "${serverId}".`,
    );
  } catch (error) {
    timedOut = true;
    throw error;
  }
}

export function resetDesignHostBridgeForTests(): void {
  const state = getSharedBridge();
  state.hosts.clear();
  state.pendingRegistrations.clear();
  state.unidentified.clear();
  notifyPendingWaitersIfEmpty(state);
  state.hostWaiters.clear();
  state.changeListeners.clear();
  state.activeOpenOpId = 0;
}
