import type { ChatAnnotationEntry } from "../shared/chat-annotation-record";
import {
  buildChatMessageKey,
  makeMessageContentHash,
  parseChatBlocks,
  type ChatBlock,
} from "../shared/chat-annotations";
import type { ReportDraftPayload } from "../shared/drafts";
import type { ReportBlock, ReportInboxItem } from "../shared/types";
import { importMigratedReportAnnotations } from "./chat-annotation-store";
import { deleteLocalDraft, getDraftPayload, upsertLocalDraft } from "./draft-store";

export interface LegacyReportRecoveryPlan {
  readonly migratedEntries: readonly ChatAnnotationEntry[];
  readonly unmatchedAnnotations: Readonly<Record<string, string>>;
  readonly generalNote: string;
}

function normalizeMatchText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function findMatchingChatBlock(
  reportBlock: ReportBlock,
  reportBlockIndex: number,
  chatBlocks: readonly ChatBlock[],
): ChatBlock | null {
  const targetMd = normalizeMatchText(reportBlock.markdown);
  const targetQuote = normalizeMatchText(reportBlock.quoteText);
  const byExactMd = chatBlocks.find(
    (candidate) => candidate.annotatable && normalizeMatchText(candidate.markdown) === targetMd,
  );
  if (byExactMd) return byExactMd;

  const byQuote = chatBlocks.find(
    (candidate) =>
      candidate.annotatable &&
      targetQuote.length > 0 &&
      normalizeMatchText(candidate.quoteText) === targetQuote,
  );
  if (byQuote) return byQuote;

  const atIndex = chatBlocks[reportBlockIndex];
  if (atIndex && atIndex.annotatable && atIndex.kind === reportBlock.kind) return atIndex;

  return null;
}

/**
 * Splits a legacy ReportCard draft into chat-annotation entries (for matched blocks) and residual
 * text (`generalNote` plus any annotations whose block id no longer matches the report body).
 */
export function buildLegacyReportRecoveryPlan(
  item: ReportInboxItem,
  draft: ReportDraftPayload | null,
  nowMs = Date.now(),
): LegacyReportRecoveryPlan {
  if (!draft) {
    return { migratedEntries: [], unmatchedAnnotations: {}, generalNote: "" };
  }
  const chatBlocks = parseChatBlocks(item.replyText);
  const contentHash = makeMessageContentHash(item.replyText);
  const messageOrder = Date.parse(item.lastReplyAtIso) || item.askedAt || nowMs;
  const messageKey = item.replyMessageId
    ? buildChatMessageKey(
        { text: item.replyText, messageId: item.replyMessageId, contentHash },
        messageOrder,
      )
    : `msg:hash:${contentHash}`;

  const blockIndexById = new Map<string, { block: ReportBlock; index: number }>();
  item.blocks.forEach((block, index) => {
    blockIndexById.set(block.id, { block, index });
  });

  const migratedEntries: ChatAnnotationEntry[] = [];
  const unmatchedAnnotations: Record<string, string> = {};

  for (const [blockId, rawNote] of Object.entries(draft.annotations)) {
    const note = rawNote.trim();
    if (!note) continue;
    const found = blockIndexById.get(blockId);
    const chatBlock = found ? findMatchingChatBlock(found.block, found.index, chatBlocks) : null;
    if (!chatBlock) {
      unmatchedAnnotations[blockId] = note;
      continue;
    }
    migratedEntries.push({
      id: `legacy-report:${item.fingerprint}:${blockId}`.slice(0, 400),
      serverId: item.serverId,
      agentId: item.agentId,
      messageKey,
      messageOrder,
      blockId: chatBlock.id,
      blockIndex: chatBlock.index,
      blockKind: chatBlock.kind,
      quoteText: chatBlock.quoteText,
      fullBlockQuoteText: chatBlock.quoteText,
      isPartialQuote: false,
      note,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
  }

  return {
    migratedEntries,
    unmatchedAnnotations,
    generalNote: draft.generalNote.trim(),
  };
}

export function formatLegacyReportResidualText(
  draft: ReportDraftPayload | null,
  item: ReportInboxItem,
): string {
  if (!draft) return "";
  const plan = buildLegacyReportRecoveryPlan(item, draft);
  const parts: string[] = [];
  for (const note of Object.values(plan.unmatchedAnnotations)) {
    if (note.trim()) parts.push(note.trim());
  }
  if (plan.generalNote) parts.push(plan.generalNote);
  return parts.join("\n\n");
}

/**
 * Migrates matched legacy block annotations into the chat-annotation store. Only deletes or trims
 * the legacy draft once the migrated notes are durably staged in the annotation store.
 */
export function migrateLegacyReportDraft(item: ReportInboxItem): {
  migratedCount: number;
  residualText: string;
} {
  const draft = getDraftPayload(item.fingerprint, "report");
  if (!draft) return { migratedCount: 0, residualText: "" };

  const plan = buildLegacyReportRecoveryPlan(item, draft);
  const residualParts = [
    ...Object.values(plan.unmatchedAnnotations),
    ...(plan.generalNote ? [plan.generalNote] : []),
  ];
  const residualText = residualParts.join("\n\n");

  if (plan.migratedEntries.length === 0) {
    return { migratedCount: 0, residualText };
  }

  const staged = importMigratedReportAnnotations(
    item.serverId,
    item.agentId,
    plan.migratedEntries,
  );
  if (!staged) {
    return { migratedCount: 0, residualText };
  }

  if (residualText.length === 0) {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
  } else {
    upsertLocalDraft({
      fingerprint: item.fingerprint,
      serverId: item.serverId,
      agentId: item.agentId,
      workspaceId: item.workspaceId,
      payload: {
        ...draft,
        annotations: { ...plan.unmatchedAnnotations },
        editingBlockId: null,
      },
      immediate: true,
    });
  }

  return { migratedCount: plan.migratedEntries.length, residualText };
}
