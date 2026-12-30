import { z } from "zod";
import type { ChatBlock } from "./chat-annotations";

export const CHAT_BLOCK_KINDS = [
  "heading",
  "paragraph",
  "list-item",
  "quote",
  "code",
  "table",
  "math",
  "hr",
] as const;

export const ANNOTATION_NOTE_MAX_LENGTH = 8000;
export const ANNOTATION_QUOTE_MAX_LENGTH = 4000;
export const ANNOTATION_OPS_MAX_PER_CALL = 200;

const annotationIdSchema = z.string().min(1).max(400);

export const annotationDeliveryStatusSchema = z.enum([
  "delivering",
  "delivered",
  "failed",
  "uncertain",
]);

export type AnnotationDeliveryStatus = z.output<typeof annotationDeliveryStatusSchema>;

export const chatAnnotationEntrySchema = z.object({
  id: annotationIdSchema,
  serverId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  messageKey: z.string().min(1).max(200),
  messageOrder: z.number().finite(),
  blockId: z.string().min(1).max(160),
  blockIndex: z.number().int().nonnegative(),
  blockKind: z.enum(CHAT_BLOCK_KINDS),
  quoteText: z.string().max(ANNOTATION_QUOTE_MAX_LENGTH),
  fullBlockQuoteText: z.string().max(ANNOTATION_QUOTE_MAX_LENGTH),
  isPartialQuote: z.boolean(),
  /** Tells repeated text in one block apart; absent on whole-block and older notes. */
  quoteStart: z.number().int().nonnegative().optional(),
  note: z.string().max(ANNOTATION_NOTE_MAX_LENGTH),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  /** Absent while the note is still waiting to be sent. */
  sentAt: z.number().finite().optional(),
  /** Host-assigned outbox tracking fields for async annotation delivery. */
  outboxId: z.string().min(1).max(160).optional(),
  deliveryStatus: annotationDeliveryStatusSchema.optional(),
  deliveryError: z.string().max(1000).optional(),
  deliveryRevision: z.number().int().nonnegative().optional(),
  hasMergedComposer: z.boolean().optional(),
});

export type ChatAnnotationEntry = Readonly<z.output<typeof chatAnnotationEntrySchema>>;

export const annotationDeleteSchema = z.object({
  id: annotationIdSchema,
  deletedAt: z.number().finite(),
});

export type AnnotationDelete = Readonly<z.output<typeof annotationDeleteSchema>>;

export const annotationOpsSchema = z.object({
  upserts: z.array(chatAnnotationEntrySchema).max(ANNOTATION_OPS_MAX_PER_CALL),
  deletes: z.array(annotationDeleteSchema).max(ANNOTATION_OPS_MAX_PER_CALL),
});

export type AnnotationOps = z.output<typeof annotationOpsSchema>;

export const annotationApplyResultSchema = z.object({
  ok: z.literal(true),
  /** Authoritative post-apply state for every id touched by the call. */
  upserts: z.array(chatAnnotationEntrySchema),
  deletes: z.array(annotationDeleteSchema),
});

export type AnnotationApplyResult = z.output<typeof annotationApplyResultSchema>;

/** `snapshot` replaces everything known about the session; `change` applies on top of it. */
export const annotationSessionEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot"), entries: z.array(chatAnnotationEntrySchema) }),
  z.object({
    kind: z.literal("change"),
    upserts: z.array(chatAnnotationEntrySchema),
    deletes: z.array(annotationDeleteSchema),
  }),
]);

export type AnnotationSessionEvent = z.output<typeof annotationSessionEventSchema>;

export function isSentAnnotation(
  entry: ChatAnnotationEntry,
): entry is ChatAnnotationEntry & { readonly sentAt: number } {
  return entry.sentAt !== undefined;
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left > right ? 1 : -1;
}

/** Deterministic tie-breaker so equal-timestamp updates converge regardless of arrival order. */
function compareEqualTimestampEntries(
  incoming: ChatAnnotationEntry,
  existing: ChatAnnotationEntry,
): number {
  if (incoming.createdAt !== existing.createdAt) {
    return incoming.createdAt - existing.createdAt;
  }
  const byNote = compareStrings(incoming.note, existing.note);
  if (byNote !== 0) return byNote;
  const byQuote = compareStrings(incoming.quoteText, existing.quoteText);
  if (byQuote !== 0) return byQuote;
  return compareStrings(incoming.blockId, existing.blockId);
}

/** Strips server-owned delivery fields from untrusted client-supplied annotation writes. */
export function stripClientDeliveryFields(entry: ChatAnnotationEntry): ChatAnnotationEntry {
  if (
    entry.outboxId === undefined &&
    entry.deliveryStatus === undefined &&
    entry.deliveryError === undefined &&
    entry.deliveryRevision === undefined &&
    entry.hasMergedComposer === undefined
  ) {
    return entry;
  }
  const {
    outboxId: _outboxId,
    deliveryStatus: _deliveryStatus,
    deliveryError: _deliveryError,
    deliveryRevision: _deliveryRevision,
    hasMergedComposer: _hasMergedComposer,
    ...clean
  } = entry;
  return clean;
}

/**
 * Sent records keep their note/quote content immutable once created; only strictly newer
 * host-assigned `deliveryRevision` transitions may advance delivery status fields. Drafts
 * converge by latest `updatedAt` with a deterministic tie-breaker.
 */
export function supersedesAnnotation(
  incoming: ChatAnnotationEntry,
  existing: ChatAnnotationEntry | undefined,
): boolean {
  if (!existing) return true;
  if (isSentAnnotation(existing) && isSentAnnotation(incoming)) {
    return (
      incoming.deliveryRevision !== undefined &&
      incoming.deliveryRevision > (existing.deliveryRevision ?? 0)
    );
  }
  if (isSentAnnotation(existing) !== isSentAnnotation(incoming)) return isSentAnnotation(incoming);
  if (incoming.updatedAt !== existing.updatedAt) return incoming.updatedAt > existing.updatedAt;
  return compareEqualTimestampEntries(incoming, existing) > 0;
}

export interface AnnotationStateMaps {
  readonly entries: Map<string, ChatAnnotationEntry>;
  readonly deletedAt: Map<string, number>;
}

export interface AppliedAnnotationOps {
  readonly changed: boolean;
  readonly appliedUpserts: ChatAnnotationEntry[];
  readonly appliedDeletes: AnnotationDelete[];
  readonly resolvedUpserts: ChatAnnotationEntry[];
  readonly resolvedDeletes: AnnotationDelete[];
}

/**
 * Order-independent LWW-Element-Set merge for one session:
 * - Tombstones only move forward (`max(existing, incoming)`), so arrival order cannot flip state.
 * - An entry is live iff `entry.updatedAt > deletedAt[id]` (ties favor delete, so sending a draft
 *   by deleting at `draft.updatedAt` consumes unmodified drafts while preserving newer edits).
 */
export function applyAnnotationOpsToState(
  state: AnnotationStateMaps,
  ops: AnnotationOps,
  options: { readonly agentId?: string; readonly serverId?: string } = {},
): AppliedAnnotationOps {
  const touched = new Set<string>();
  const appliedDeletes: AnnotationDelete[] = [];
  const appliedUpserts: ChatAnnotationEntry[] = [];
  let changed = false;

  for (const del of ops.deletes) {
    touched.add(del.id);
    const prevDeletedAt = state.deletedAt.get(del.id) ?? Number.NEGATIVE_INFINITY;
    if (del.deletedAt > prevDeletedAt) {
      state.deletedAt.set(del.id, del.deletedAt);
      changed = true;
    }
    const effectiveDeletedAt = state.deletedAt.get(del.id)!;
    const existing = state.entries.get(del.id);
    if (existing && existing.updatedAt <= effectiveDeletedAt) {
      state.entries.delete(del.id);
      appliedDeletes.push({ id: del.id, deletedAt: effectiveDeletedAt });
      changed = true;
    } else if (del.deletedAt > prevDeletedAt) {
      appliedDeletes.push({ id: del.id, deletedAt: effectiveDeletedAt });
    }
  }

  for (const rawEntry of ops.upserts) {
    if (options.agentId && rawEntry.agentId !== options.agentId) continue;
    const entry =
      options.serverId && rawEntry.serverId !== options.serverId
        ? { ...rawEntry, serverId: options.serverId }
        : rawEntry;
    touched.add(entry.id);
    const tombstone = state.deletedAt.get(entry.id) ?? Number.NEGATIVE_INFINITY;
    if (entry.updatedAt <= tombstone) continue;
    const existing = state.entries.get(entry.id);
    if (!supersedesAnnotation(entry, existing)) continue;
    const nextEntry: ChatAnnotationEntry =
      existing && isSentAnnotation(existing) && isSentAnnotation(entry)
        ? {
            ...existing,
            updatedAt: Math.max(existing.updatedAt, entry.updatedAt),
            ...(entry.outboxId !== undefined ? { outboxId: entry.outboxId } : {}),
            ...(entry.deliveryStatus !== undefined
              ? { deliveryStatus: entry.deliveryStatus }
              : { deliveryStatus: undefined }),
            ...(entry.deliveryError !== undefined
              ? { deliveryError: entry.deliveryError }
              : { deliveryError: undefined }),
            ...(entry.deliveryRevision !== undefined
              ? { deliveryRevision: entry.deliveryRevision }
              : {}),
            ...(entry.hasMergedComposer !== undefined
              ? { hasMergedComposer: entry.hasMergedComposer }
              : {}),
          }
        : entry;
    state.entries.set(entry.id, nextEntry);
    appliedUpserts.push(nextEntry);
    changed = true;
  }

  const resolvedUpserts: ChatAnnotationEntry[] = [];
  const resolvedDeletes: AnnotationDelete[] = [];
  for (const id of touched) {
    const live = state.entries.get(id);
    if (live) {
      resolvedUpserts.push(live);
    } else {
      const deletedAt = state.deletedAt.get(id);
      if (deletedAt !== undefined) {
        resolvedDeletes.push({ id, deletedAt });
      }
    }
  }

  return {
    changed,
    appliedUpserts,
    appliedDeletes,
    resolvedUpserts,
    resolvedDeletes,
  };
}

function blockTextFingerprint(blockId: string): string {
  return blockId.slice(blockId.lastIndexOf("-") + 1);
}

/**
 * Places a message's annotations on its paragraphs. Paseo can hand the same reply over with a
 * different paragraph count (a partly loaded page, for example), so a note whose exact block is
 * missing follows its text to the nearest paragraph with the same content. A note whose text is
 * gone stays out of the result; the session list still shows it.
 */
export function placeAnnotationsOnBlocks(
  blocks: readonly ChatBlock[],
  entries: readonly ChatAnnotationEntry[],
): ReadonlyMap<string, ChatAnnotationEntry[]> {
  const placed = new Map<string, ChatAnnotationEntry[]>();
  if (entries.length === 0) return placed;
  const blockIds = new Set(blocks.map((block) => block.id));
  for (const entry of entries) {
    let blockId: string | null = blockIds.has(entry.blockId) ? entry.blockId : null;
    if (blockId === null) {
      const wanted = blockTextFingerprint(entry.blockId);
      let nearest = Number.POSITIVE_INFINITY;
      for (const block of blocks) {
        if (blockTextFingerprint(block.id) !== wanted) continue;
        const distance = Math.abs(block.index - entry.blockIndex);
        if (distance < nearest) {
          nearest = distance;
          blockId = block.id;
        }
      }
    }
    if (blockId === null) continue;
    const bucket = placed.get(blockId);
    if (bucket) bucket.push(entry);
    else placed.set(blockId, [entry]);
  }
  return placed;
}
