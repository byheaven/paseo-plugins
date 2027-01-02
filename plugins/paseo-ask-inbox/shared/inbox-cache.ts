import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { estimateUtf8Bytes } from "./drafts";
import {
  hostInboxSnapshotSchema,
  sortInboxItems,
  type HostInboxSnapshot,
} from "./inbox-snapshot";
import { isRateLimitErrorItem } from "./recovery-contract";
import type { PersistedInboxItem, PersistedInboxItemKind } from "./types";

export const INBOX_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const INBOX_CACHE_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const INBOX_CACHE_MAX_HOSTS = 12;
export const INBOX_CACHE_MAX_ITEMS_PER_HOST = 60;
export const INBOX_CACHE_MAX_BYTES_PER_HOST = 192 * 1024;
export const INBOX_CACHE_MAX_TOTAL_BYTES = 512 * 1024;
export const INBOX_CACHE_MAX_TOMBSTONES = 300;
export const INBOX_CACHE_MAX_DISMISSED_AGENTS = 200;
export const LIVE_SETTLEMENT_GRACE_MS = 12_000;

export const cachedHostInboxRecordSchema = z.object({
  snapshot: hostInboxSnapshotSchema,
  savedAtMs: z.number().int().nonnegative(),
});

export type CachedHostInboxRecord = z.output<typeof cachedHostInboxRecordSchema>;

export const pendingReportReadOpSchema = z.object({
  fingerprint: z.string().min(1).max(320),
  serverId: z.string().min(1).max(128),
  hostLabel: z.string().max(128).default(""),
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().max(128).nullable().default(null),
  provider: z.string().max(64).default(""),
  agentTitle: z.string().max(240).default(""),
  projectKey: z.string().max(128).default("general"),
  projectLabel: z.string().max(128).default("General"),
  scheduleId: z.string().max(128).nullable().default(null),
  isBot: z.boolean().default(false),
  askedAt: z.number().int().nonnegative(),
  lastReplyAtIso: z.string().max(64),
  summary: z.string().max(400).default(""),
  replyText: z.string().max(16_000).default(""),
  cursor: z
    .object({
      epoch: z.string().min(1).max(128),
      seq: z.number().int().nonnegative(),
    })
    .optional(),
  readAtMs: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export type PendingReportReadOp = z.output<typeof pendingReportReadOpSchema>;

export const deviceInboxCacheSchema = z.object({
  hosts: z.record(z.string(), cachedHostInboxRecordSchema).default({}),
  settledAt: z.record(z.string(), z.number().int().nonnegative()).default({}),
  dismissedAgents: z.record(z.string(), z.number().int().nonnegative()).default({}),
  /** Legacy timestamp-only pending reads map kept optional for smooth upgrade. */
  pendingReads: z.record(z.string(), z.number().int().nonnegative()).default({}),
  /** Self-contained offline report read operations awaiting explicit host confirmation. */
  pendingReadOps: z.record(z.string(), pendingReportReadOpSchema).default({}),
  /** Monotonic consumed/cancelled tombstones for pending read operations across tabs. */
  pendingReadTombstones: z.record(z.string(), z.number().int().nonnegative()).default({}),
});

export type DeviceInboxCache = z.output<typeof deviceInboxCacheSchema>;

export const inboxSnapshotDeviceSettings = defineSettings({
  id: "inbox-snapshots-cache",
  scope: "device",
  version: 1,
  schema: deviceInboxCacheSchema,
});

export function isQuestionInboxItemKind(kind: PersistedInboxItemKind): boolean {
  return kind === "structured-question" || kind === "text-question" || kind === "native-question";
}

export function agentDismissalKey(serverId: string, agentId: string): string {
  return `${serverId}/${agentId}`;
}

export function extractFingerprintServerId(fingerprint: string | null | undefined): string | null {
  if (!fingerprint) return null;
  const first = fingerprint.indexOf(":");
  if (first <= 0) return null;
  const second = fingerprint.indexOf(":", first + 1);
  if (second <= first + 1) return null;
  const prefix = fingerprint.slice(0, first);
  if (
    prefix !== "card" &&
    prefix !== "text" &&
    prefix !== "native" &&
    prefix !== "perm" &&
    prefix !== "err" &&
    prefix !== "report"
  ) {
    return null;
  }
  return fingerprint.slice(first + 1, second) || null;
}

export function isCachedHostRecordFresh(
  record: CachedHostInboxRecord,
  nowMs: number,
  ttlMs = INBOX_CACHE_TTL_MS,
): boolean {
  if (!Number.isFinite(record.savedAtMs) || record.savedAtMs <= 0) return false;
  return nowMs - record.savedAtMs <= ttlMs;
}

function lookupTimestamp(
  source: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  key: string,
): number | undefined {
  if ("get" in source && typeof source.get === "function") {
    return (source as ReadonlyMap<string, number>).get(key);
  }
  return (source as Readonly<Record<string, number>>)[key];
}

function hasPendingReadOp(
  source:
    | ReadonlyMap<string, PendingReportReadOp>
    | Readonly<Record<string, PendingReportReadOp>>
    | undefined,
  key: string,
): boolean {
  if (!source) return false;
  if ("has" in source && typeof source.has === "function") {
    return (source as ReadonlyMap<string, PendingReportReadOp>).has(key);
  }
  return Boolean((source as Readonly<Record<string, PendingReportReadOp>>)[key]);
}

export function isInboxItemSuppressedByLocalState(params: {
  readonly item: PersistedInboxItem;
  readonly isLiveSnapshot: boolean;
  readonly settledAt: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly dismissedAgents: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly pendingReadOps?:
    | ReadonlyMap<string, PendingReportReadOp>
    | Readonly<Record<string, PendingReportReadOp>>;
  readonly nowMs: number;
  readonly liveGraceMs?: number;
}): boolean {
  const { item, isLiveSnapshot, settledAt, dismissedAgents, pendingReadOps, nowMs } = params;
  const liveGraceMs = params.liveGraceMs ?? LIVE_SETTLEMENT_GRACE_MS;

  // Rate-limit stops surface on Workspaces rows and via direct push, never as Inbox items.
  if (item.kind === "error" && isRateLimitErrorItem(item)) {
    return true;
  }

  if (hasPendingReadOp(pendingReadOps, item.fingerprint)) {
    return true;
  }

  const isUncertainTextQuestion =
    item.kind === "text-question" && item.deliveryStatus === "uncertain";

  const settledTs = lookupTimestamp(settledAt, item.fingerprint);
  if (settledTs !== undefined && settledTs > 0 && !(isLiveSnapshot && isUncertainTextQuestion)) {
    const reopenedMs =
      item.kind === "structured-question" && typeof item.cardData.reopenedAt === "string"
        ? Date.parse(item.cardData.reopenedAt)
        : 0;
    const deliveryFailedIso =
      item.kind === "structured-question"
        ? item.cardData.deliveryFailedAt
        : item.kind === "text-question"
          ? item.deliveryFailedAt
          : undefined;
    const deliveryFailedMs =
      typeof deliveryFailedIso === "string" ? Date.parse(deliveryFailedIso) : 0;
    const reopenedOrFailedAfterLocalSettle =
      isLiveSnapshot &&
      ((Number.isFinite(reopenedMs) && reopenedMs > 0 && reopenedMs >= settledTs) ||
        (Number.isFinite(deliveryFailedMs) && deliveryFailedMs > 0 && deliveryFailedMs >= settledTs));
    if (!reopenedOrFailedAfterLocalSettle && (!isLiveSnapshot || nowMs - settledTs <= liveGraceMs)) {
      return true;
    }
  }

  if (item.kind === "text-question") {
    // Older snapshots cannot distinguish a marked internal review from a user question.
    if (!item.replySource) return true;
    // Never let legacy or earlier agent dismissals hide an active uncertain FIFO head blocker.
    if (isUncertainTextQuestion) return false;
    const key = agentDismissalKey(item.serverId, item.agentId);
    const dismissedUntil = lookupTimestamp(dismissedAgents, key);
    if (dismissedUntil !== undefined && dismissedUntil > 0 && item.askedAt <= dismissedUntil) {
      if (!isLiveSnapshot || nowMs - dismissedUntil <= liveGraceMs) {
        return true;
      }
    }
  }

  return false;
}

export function filterSnapshotItemsForLocalState(params: {
  readonly snapshot: HostInboxSnapshot;
  readonly isLiveSnapshot: boolean;
  readonly settledAt: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly dismissedAgents: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly pendingReadOps?:
    | ReadonlyMap<string, PendingReportReadOp>
    | Readonly<Record<string, PendingReportReadOp>>;
  readonly nowMs: number;
  readonly liveGraceMs?: number;
}): HostInboxSnapshot {
  const filtered = params.snapshot.items.filter(
    (item) =>
      !isInboxItemSuppressedByLocalState({
        item,
        isLiveSnapshot: params.isLiveSnapshot,
        settledAt: params.settledAt,
        dismissedAgents: params.dismissedAgents,
        pendingReadOps: params.pendingReadOps,
        nowMs: params.nowMs,
        liveGraceMs: params.liveGraceMs,
      }),
  );
  if (filtered.length === params.snapshot.items.length) {
    return params.snapshot;
  }
  return {
    ...params.snapshot,
    items: filtered,
  };
}

export function boundSnapshotForCache(
  snapshot: HostInboxSnapshot,
  options: {
    maxItems?: number;
    maxBytes?: number;
  } = {},
): HostInboxSnapshot {
  const maxItems = options.maxItems ?? INBOX_CACHE_MAX_ITEMS_PER_HOST;
  const maxBytes = options.maxBytes ?? INBOX_CACHE_MAX_BYTES_PER_HOST;

  const sorted = sortInboxItems(snapshot.items.slice()).slice(0, maxItems);
  let candidate: HostInboxSnapshot = {
    ...snapshot,
    items: sorted,
  };
  delete candidate.awaitingWorkspaceIds;
  delete candidate.rateLimitedAgentIds;
  if (estimateUtf8Bytes(candidate) <= maxBytes) {
    return candidate;
  }

  // Preserve inbox cards first when workspace timestamps exceed the device budget.
  if (candidate.workspaceActivityAtMs) {
    delete candidate.workspaceActivityAtMs;
    if (estimateUtf8Bytes(candidate) <= maxBytes) return candidate;
  }
  const kept: PersistedInboxItem[] = [];
  for (const item of sorted) {
    const next: HostInboxSnapshot = { ...candidate, items: [...kept, item] };
    if (estimateUtf8Bytes(next) <= maxBytes) {
      kept.push(item);
    }
  }
  candidate = { ...candidate, items: kept };
  return candidate;
}

export function pruneDeviceInboxCache(
  input: DeviceInboxCache,
  nowMs: number,
  options: {
    hostTtlMs?: number;
    tombstoneTtlMs?: number;
    maxHosts?: number;
    maxItemsPerHost?: number;
    maxBytesPerHost?: number;
    maxTotalBytes?: number;
    maxTombstones?: number;
    maxDismissedAgents?: number;
  } = {},
): DeviceInboxCache {
  const hostTtlMs = options.hostTtlMs ?? INBOX_CACHE_TTL_MS;
  const tombstoneTtlMs = options.tombstoneTtlMs ?? INBOX_CACHE_TOMBSTONE_TTL_MS;
  const maxHosts = options.maxHosts ?? INBOX_CACHE_MAX_HOSTS;
  const maxItemsPerHost = options.maxItemsPerHost ?? INBOX_CACHE_MAX_ITEMS_PER_HOST;
  const maxBytesPerHost = options.maxBytesPerHost ?? INBOX_CACHE_MAX_BYTES_PER_HOST;
  const maxTotalBytes = options.maxTotalBytes ?? INBOX_CACHE_MAX_TOTAL_BYTES;
  const maxTombstones = options.maxTombstones ?? INBOX_CACHE_MAX_TOMBSTONES;
  const maxDismissedAgents = options.maxDismissedAgents ?? INBOX_CACHE_MAX_DISMISSED_AGENTS;

  const tombstoneCutoff = nowMs - tombstoneTtlMs;
  const settledEntries = Object.entries(input.settledAt)
    .filter(([, ts]) => Number.isFinite(ts) && ts > 0 && ts >= tombstoneCutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxTombstones);
  const settledAt = Object.fromEntries(settledEntries);

  const pendingReads = Object.fromEntries(
    Object.entries(input.pendingReads ?? {})
      .filter(([, ts]) => Number.isFinite(ts) && ts >= tombstoneCutoff)
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxTombstones),
  );

  const pendingReadTombstones = Object.fromEntries(
    Object.entries(input.pendingReadTombstones ?? {})
      .filter(([, ts]) => Number.isFinite(ts) && ts > 0 && ts >= tombstoneCutoff)
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxTombstones),
  );

  const pendingReadOps = Object.fromEntries(
    Object.entries(input.pendingReadOps ?? {})
      .filter(([fp, op]) => {
        if (!Number.isFinite(op.updatedAt) || op.updatedAt < tombstoneCutoff) return false;
        const tombstone = pendingReadTombstones[fp] ?? 0;
        return op.updatedAt > tombstone;
      })
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, maxTombstones),
  );

  const dismissedEntries = Object.entries(input.dismissedAgents)
    .filter(([, ts]) => Number.isFinite(ts) && ts > 0 && ts >= tombstoneCutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxDismissedAgents);
  const dismissedAgents = Object.fromEntries(dismissedEntries);

  const freshHosts = Object.entries(input.hosts)
    .filter(([, record]) => isCachedHostRecordFresh(record, nowMs, hostTtlMs))
    .sort((a, b) => b[1].savedAtMs - a[1].savedAtMs)
    .slice(0, maxHosts)
    .map(([serverId, record]) => {
      const stripped = filterSnapshotItemsForLocalState({
        snapshot: record.snapshot,
        isLiveSnapshot: false,
        settledAt,
        dismissedAgents,
        pendingReadOps,
        nowMs,
      });
      const bounded = boundSnapshotForCache(stripped, {
        maxItems: maxItemsPerHost,
        maxBytes: maxBytesPerHost,
      });
      return [
        serverId,
        {
          snapshot: bounded,
          savedAtMs: record.savedAtMs,
        },
      ] as const;
    });

  const hosts: Record<string, CachedHostInboxRecord> = {};
  const metaOverhead = estimateUtf8Bytes({
    hosts: {},
    settledAt,
    dismissedAgents,
    pendingReads,
    pendingReadOps,
    pendingReadTombstones,
  });
  let runningBytes = metaOverhead;
  for (const [serverId, record] of freshHosts) {
    const entryBytes = estimateUtf8Bytes({ [serverId]: record });
    if (runningBytes + entryBytes <= maxTotalBytes) {
      hosts[serverId] = record;
      runningBytes += entryBytes;
    } else if (record.snapshot.items.length > 0) {
      const emptyRecord: CachedHostInboxRecord = {
        snapshot: { ...record.snapshot, items: [] },
        savedAtMs: record.savedAtMs,
      };
      const emptyBytes = estimateUtf8Bytes({ [serverId]: emptyRecord });
      if (runningBytes + emptyBytes <= maxTotalBytes) {
        hosts[serverId] = emptyRecord;
        runningBytes += emptyBytes;
      }
    }
  }

  return {
    hosts,
    settledAt,
    dismissedAgents,
    pendingReads,
    pendingReadOps,
    pendingReadTombstones,
  };
}
