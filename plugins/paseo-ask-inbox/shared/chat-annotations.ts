import { z } from "zod";
import { CHAT_BLOCK_KINDS, type ChatAnnotationEntry } from "./chat-annotation-record";
import { tokenizeMarkdownBlocks } from "./markdown-blocks";
import { fingerprintString, isSystemEnvelope } from "./question-parser";
import { buildConciseBlockQuote } from "./quote-anchor";
import { isNoReplyText } from "./report-blocks";

export const CHAT_ANNOTATION_TIMELINE_KIND = "ask-inbox-chat-message";
export const CHAT_ANNOTATION_TIMELINE_VERSION = 1;

export const chatAnnotationTimelineDataSchema = z.object({
  text: z.string(),
  messageId: z.string().optional(),
  contentHash: z.string(),
});

export type ChatAnnotationTimelineData = z.output<typeof chatAnnotationTimelineDataSchema>;

export type ChatBlockKind = (typeof CHAT_BLOCK_KINDS)[number];

export interface ChatBlock {
  readonly id: string;
  readonly index: number;
  readonly kind: ChatBlockKind;
  readonly level?: number;
  readonly markdown: string;
  readonly quoteText: string;
  readonly annotatable: boolean;
  readonly swipeable: boolean;
  readonly listOrdered?: boolean;
  readonly listNumber?: number;
}

const MAX_SELECTION_QUOTE_LEN = 600;
const MAX_MESSAGE_ID_KEY_LEN = 180;

export function buildBlockQuoteExcerpt(kind: ChatBlockKind, markdown: string): string {
  return buildConciseBlockQuote(kind, markdown);
}

export function sanitizeSelectedQuote(raw: string): string {
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(/^\n+|\n+$/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= MAX_SELECTION_QUOTE_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_SELECTION_QUOTE_LEN - 1)}…`;
}

function makeChatBlock(params: {
  index: number;
  kind: ChatBlockKind;
  markdown: string;
  level?: number;
  listOrdered?: boolean;
  listNumber?: number;
}): ChatBlock {
  const trimmed = params.markdown.trim();
  const annotatable = params.kind !== "hr";
  const swipeable =
    params.kind === "paragraph" ||
    params.kind === "heading" ||
    params.kind === "list-item" ||
    params.kind === "quote" ||
    params.kind === "math";
  return {
    id: `cblk-${params.index}-${fingerprintString(trimmed)}`,
    index: params.index,
    kind: params.kind,
    ...(params.level !== undefined ? { level: params.level } : {}),
    markdown: trimmed,
    quoteText: annotatable ? buildBlockQuoteExcerpt(params.kind, trimmed) : "",
    annotatable,
    swipeable,
    ...(params.listOrdered !== undefined ? { listOrdered: params.listOrdered } : {}),
    ...(params.listNumber !== undefined ? { listNumber: params.listNumber } : {}),
  };
}

export function parseChatBlocks(source: string): ChatBlock[] {
  return tokenizeMarkdownBlocks(source).map((token, index) =>
    makeChatBlock({
      index,
      kind: token.kind,
      markdown: token.markdown,
      ...(token.level !== undefined ? { level: token.level } : {}),
      ...(token.listOrdered !== undefined ? { listOrdered: token.listOrdered } : {}),
      ...(token.listNumber !== undefined ? { listNumber: token.listNumber } : {}),
    }),
  );
}

export function toBlockquote(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  return normalized
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

export function formatBareQuote(quoteText: string): string {
  const quoted = toBlockquote(quoteText);
  return quoted ? `${quoted}\n\n` : "";
}

export function formatSingleAnnotation(quoteText: string, note: string): string {
  const quoted = toBlockquote(quoteText);
  const trimmedNote = note.trim();
  if (quoted && trimmedNote) return `${quoted}\n\n${trimmedNote}`;
  if (trimmedNote) return trimmedNote;
  return quoted;
}

export function sortChatAnnotations(
  entries: readonly ChatAnnotationEntry[],
): ChatAnnotationEntry[] {
  return [...entries].sort((a, b) => {
    if (a.messageOrder !== b.messageOrder) return a.messageOrder - b.messageOrder;
    if (a.blockIndex !== b.blockIndex) return a.blockIndex - b.blockIndex;
    const quoteOrder = (a.quoteStart ?? 0) - (b.quoteStart ?? 0);
    if (quoteOrder !== 0) return quoteOrder;
    return a.createdAt - b.createdAt;
  });
}

export function resolveOutgoingAnnotationQuote(
  entry: Pick<ChatAnnotationEntry, "blockKind" | "quoteText" | "isPartialQuote">,
): string {
  if (entry.isPartialQuote) return entry.quoteText;
  return buildBlockQuoteExcerpt(entry.blockKind, entry.quoteText) || entry.quoteText;
}

export function formatChatAnnotationsReply(entries: readonly ChatAnnotationEntry[]): string {
  const ordered = sortChatAnnotations(entries);
  const sections: string[] = [];
  for (const entry of ordered) {
    const formatted = formatSingleAnnotation(resolveOutgoingAnnotationQuote(entry), entry.note);
    if (formatted) sections.push(formatted);
  }
  return sections.join("\n\n");
}

export function appendAnnotationsToPrompt(
  existingPrompt: string,
  addition: string,
  options: { trailingBlankLine?: boolean } = {},
): string {
  const normalizedAddition = addition.replace(/\r\n?/g, "\n").trim();
  if (!normalizedAddition) return existingPrompt;
  const suffix = options.trailingBlankLine ? "\n\n" : "";
  if (!existingPrompt.trim()) {
    return `${normalizedAddition}${suffix}`;
  }
  const head = existingPrompt.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return `${head}\n\n${normalizedAddition}${suffix}`;
}

export function mergeAnnotationsWithComposerText(
  entries: readonly ChatAnnotationEntry[],
  composerPrompt: string,
): { text: string; mergedComposer: boolean } {
  const annotations = formatChatAnnotationsReply(entries).replace(/\r\n?/g, "\n").trim();
  const composerText = composerPrompt.replace(/\r\n?/g, "\n").trim();
  return {
    text: [annotations, composerText].filter(Boolean).join("\n\n"),
    mergedComposer: composerText.length > 0,
  };
}

export function makeMessageContentHash(text: string): string {
  return fingerprintString(text.trim());
}

/**
 * Uses the provider message id when present, else anchors by the persisted message timestamp plus
 * content hash so two identical replies in the same conversation do not share one key.
 */
export function buildChatMessageKey(
  data: ChatAnnotationTimelineData,
  timestampMs?: number,
): string {
  if (data.messageId && data.messageId.length <= MAX_MESSAGE_ID_KEY_LEN) {
    return `msg:${data.messageId}`;
  }
  if (typeof timestampMs === "number" && Number.isFinite(timestampMs) && timestampMs > 0) {
    return `msg:ts:${Math.trunc(timestampMs)}:${data.contentHash}`;
  }
  return `msg:hash:${data.contentHash}`;
}

/** Matches an annotation to a message, including legacy hash-only keys by original timestamp. */
export function annotationMatchesMessage(
  entry: Pick<ChatAnnotationEntry, "messageKey" | "messageOrder">,
  messageKey: string,
  contentHash: string,
  messageOrder: number,
): boolean {
  if (entry.messageKey === messageKey) return true;
  return entry.messageKey === `msg:hash:${contentHash}` && entry.messageOrder === messageOrder;
}

const LEGACY_TIMESTAMP_MESSAGE_KEY = /^msg:(\d{12,14}):([0-9a-z]+)$/;

export function normalizeLegacyMessageKey(messageKey: string): string {
  const match = LEGACY_TIMESTAMP_MESSAGE_KEY.exec(messageKey);
  return match ? `msg:ts:${match[1]}:${match[2]}` : messageKey;
}

export const CHAT_ANNOTATION_TRANSFORMER_ID = "ask-inbox-chat-annotations";

export function transformAssistantMessageForAnnotations(
  input: {
    item: { type: "assistant_message"; text: string; messageId?: string };
    phase: "streaming" | "complete";
  },
  options?: {
    readonly keepNoReplyIf?: (contentHash: string) => boolean;
  },
): {
  items: Array<{
    type: "plugin";
    kind: typeof CHAT_ANNOTATION_TIMELINE_KIND;
    version: typeof CHAT_ANNOTATION_TIMELINE_VERSION;
    data: ChatAnnotationTimelineData;
  }>;
} | undefined {
  if (input.phase !== "complete") return undefined;
  const text = input.item.text;
  if (!text || !text.trim()) return undefined;
  if (isSystemEnvelope(text)) return undefined;
  const contentHash = makeMessageContentHash(text);
  if (isNoReplyText(text) && !options?.keepNoReplyIf?.(contentHash)) return undefined;
  return {
    items: [
      {
        type: "plugin",
        kind: CHAT_ANNOTATION_TIMELINE_KIND,
        version: CHAT_ANNOTATION_TIMELINE_VERSION,
        data: {
          text,
          ...(input.item.messageId ? { messageId: input.item.messageId } : {}),
          contentHash,
        },
      },
    ],
  };
}
