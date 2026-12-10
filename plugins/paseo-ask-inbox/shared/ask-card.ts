import { z } from "zod";
import type { ParsedOption, ParsedQuestion } from "./types";

export const ASK_CARD_TIMELINE_KIND = "ask-card";

export const ASK_CARD_TIMELINE_VERSION = 1;

export const PENDING_CARD_METADATA_KEY = "ask-inbox.pendingCard";

export const QUESTION_DISMISSED_AT_METADATA_KEY = "ask-inbox.questionDismissedAt";

export const DISMISSED_CARD_METADATA_KEY = "ask-inbox.dismissedCard";

export const LAST_ERROR_METADATA_KEY = "ask-inbox.lastError";

export const ERROR_ACK_AT_METADATA_KEY = "ask-inbox.errorAckAt";

export const askCardOptionSchema = z.object({
  letter: z.string().min(1).max(4),
  label: z.string().min(1).max(200),
  description: z.string().max(480).optional(),
  recommended: z.boolean(),
});

export const askCardQuestionSchema = z.object({
  id: z.string().min(1).max(64),
  number: z.number().int().positive(),
  title: z.string().min(1).max(480),
  options: z.array(askCardOptionSchema).max(8),
  multiSelect: z.boolean(),
  allowCustom: z.boolean(),
});

export const askCardStatusSchema = z.enum(["pending", "answered", "dismissed", "superseded"]);

export const askCardDataSchema = z.object({
  cardId: z.string().min(1).max(96),
  createdAt: z.string().min(1).max(64),
  context: z.string().max(2400).optional(),
  summary: z.string().max(240).optional(),
  questions: z.array(askCardQuestionSchema).min(1).max(8),
  status: askCardStatusSchema,
  answeredText: z.string().max(2000).optional(),
  answeredAt: z.string().max(64).optional(),
  reason: z.enum(["replacement", "relocated"]).optional(),
});

export type AskCardData = z.output<typeof askCardDataSchema>;

export const askUserAsyncOptionInputSchema = z.object({
  label: z.string().min(1).max(160),
  description: z.string().max(400).optional(),
  recommended: z.boolean().optional(),
});

export const askUserAsyncQuestionInputSchema = z.object({
  id: z.string().min(1).max(48).optional(),
  title: z.string().min(1).max(400),
  multiSelect: z.boolean().optional(),
  allowCustom: z.boolean().optional(),
  options: z.array(askUserAsyncOptionInputSchema).max(8).optional(),
});

export const askUserAsyncInputSchema = z.object({
  summary: z.string().max(200).optional(),
  context: z
    .string()
    .max(2400)
    .optional()
    .describe(
      "Concise background shown inside the Unified Inbox card; put full in-chat conclusions and analysis in your final reply after calling this tool so Paseo keeps them expanded.",
    ),
  questions: z.array(askUserAsyncQuestionInputSchema).min(1).max(8),
});

export type AskUserAsyncInput = z.output<typeof askUserAsyncInputSchema>;

export interface PersistedErrorRecord {
  turnId: string | null;
  message: string;
  occurredAt: string;
  retrySummary?: unknown;
}

function hasRecommendedCue(text: string): boolean {
  return /(?:(?<!不)推荐|(?<!\bnot[ \t]+)(?<![\w-])recommended\b)/i.test(text);
}

function stripRecommendedLabelCue(label: string): string {
  const cleaned = label
    .replace(/^\s*(?:[（(]\s*(?:推荐|recommended)\s*[）)])\s*/i, "")
    .replace(/\s*(?:[（(]\s*(?:推荐|recommended)\s*[）)])\s*$/i, "")
    .trim();
  return cleaned || label;
}

export function normalizeAskUserQuestions(
  rawQuestions: AskUserAsyncInput["questions"],
): ParsedQuestion[] {
  return rawQuestions.map((raw, qIndex) => {
    const rawOptions = raw.options ?? [];
    const options: ParsedOption[] = rawOptions.slice(0, 8).map((opt, oIndex) => {
      const letter = String.fromCharCode(65 + oIndex);
      const rawLabel = opt.label.trim();
      const description = opt.description?.trim() || undefined;
      const recommended =
        opt.recommended === true ||
        hasRecommendedCue(rawLabel) ||
        (description ? hasRecommendedCue(description) : false);
      const label = recommended ? stripRecommendedLabelCue(rawLabel) : rawLabel;
      return {
        letter,
        label,
        ...(description ? { description } : {}),
        recommended,
      };
    });

    return {
      id: raw.id?.trim() || `q-${qIndex + 1}`,
      number: qIndex + 1,
      title: raw.title.trim(),
      options,
      multiSelect: raw.multiSelect === true,
      allowCustom: raw.allowCustom !== false,
    };
  });
}

export function parseMetadataTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isQuestionReplyDismissed(replyAtMs: number, dismissedAtRaw: unknown): boolean {
  const dismissedAtMs = parseMetadataTimestampMs(dismissedAtRaw);
  return dismissedAtMs > 0 && replyAtMs > 0 && replyAtMs <= dismissedAtMs;
}

export function parsePendingCardMetadata(raw: unknown): AskCardData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = askCardDataSchema.safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data.status === "pending" ? parsed.data : null;
}

export function parseLastErrorMetadata(raw: unknown): PersistedErrorRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const message = typeof obj.message === "string" ? obj.message.trim() : "";
  const occurredAt = typeof obj.occurredAt === "string" ? obj.occurredAt.trim() : "";
  if (!message || !occurredAt) return null;
  const turnId = typeof obj.turnId === "string" && obj.turnId.trim() ? obj.turnId.trim() : null;
  return {
    turnId,
    message,
    occurredAt,
    ...(obj.retrySummary && typeof obj.retrySummary === "object" && !Array.isArray(obj.retrySummary)
      ? { retrySummary: obj.retrySummary }
      : {}),
  };
}

export interface PermissionMcpIdentity {
  readonly server?: string | null;
  readonly tool?: string | null;
}

export interface PermissionTitleLike {
  readonly name?: string | null;
  readonly title?: string | null;
  readonly mcp?: PermissionMcpIdentity | null;
}

const GENERIC_MCP_WRAPPER_NAME = /^(?:call_mcp_tool|mcp|tool_call|codexmcpelicitation)$/i;

export function formatMcpIdentity(mcp: PermissionMcpIdentity | null | undefined): string {
  if (!mcp || typeof mcp !== "object") return "";
  const server = typeof mcp.server === "string" ? mcp.server.trim() : "";
  const tool = typeof mcp.tool === "string" ? mcp.tool.trim() : "";
  if (server && tool) return `${server}.${tool}`;
  return tool || server;
}

export function formatPermissionDisplayTitle(request: PermissionTitleLike): string {
  const mcpLabel = formatMcpIdentity(request.mcp);
  const title = typeof request.title === "string" ? request.title.trim() : "";
  const name = typeof request.name === "string" ? request.name.trim() : "";
  if (mcpLabel) {
    if (!title || GENERIC_MCP_WRAPPER_NAME.test(title) || title === name) {
      return mcpLabel;
    }
    if (title.includes(mcpLabel)) return title;
    return `${mcpLabel} · ${title}`;
  }
  return title || name || "操作审批";
}

export function formatPermissionInputPreview(
  name: string,
  input: Record<string, unknown> | null | undefined,
): string {
  if (!input || typeof input !== "object") return "";
  const command =
    typeof input.command === "string"
      ? input.command.trim()
      : typeof input.CommandLine === "string"
        ? input.CommandLine.trim()
        : "";
  if (command) return command;

  const pathValue =
    typeof input.file_path === "string"
      ? input.file_path.trim()
      : typeof input.path === "string"
        ? input.path.trim()
        : typeof input.Path === "string"
          ? input.Path.trim()
          : "";
  if (pathValue) return pathValue;

  const urlValue = typeof input.url === "string" ? input.url.trim() : "";
  if (urlValue) return urlValue;

  const entries = Object.entries(input)
    .filter(([, val]) => val !== undefined && val !== null && val !== "")
    .slice(0, 6)
    .map(([key, val]) => {
      const rendered =
        typeof val === "string"
          ? val.length > 140
            ? `${val.slice(0, 139)}…`
            : val
          : JSON.stringify(val);
      return `${key}: ${rendered}`;
    });
  if (entries.length === 0) return name;
  return entries.join("\n");
}
