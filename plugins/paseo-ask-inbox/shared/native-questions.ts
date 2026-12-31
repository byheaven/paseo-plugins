import { fingerprintString } from "./question-parser";
import { stripOptionLetterPrefix, stripQuestionNumberPrefix } from "./question-prefix";
import type {
  NativeQuestionInboxItem,
  ParsedOption,
  ParsedQuestion,
  ProjectClassification,
} from "./types";

export function asyncQuestionTool(item: { name?: string; mcp?: { tool?: string | null } | null }) {
  const name = (item.mcp?.tool || item.name || "").trim().toLowerCase().split(/__|[.:]/).at(-1);
  return name === "request_user_input_async" || name === "ask_user_async" ? name : null;
}

export interface NativePermissionRequestLike {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly title?: string | null;
  readonly description?: string | null;
  readonly input?: unknown;
}

interface RawNativeOption {
  label?: unknown;
  description?: unknown;
}

interface RawNativeQuestion {
  id?: unknown;
  header?: unknown;
  question?: unknown;
  title?: unknown;
  options?: unknown;
  multiSelect?: unknown;
  isOther?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hasRecommendedText(text: string): boolean {
  return /(?:推荐|recommended)/i.test(text);
}

function hasPositiveRecommendedText(text: string): boolean {
  return /(?:(?<!不|不太|非|并不)推荐|(?<!\bnot[ \t-]+)(?<![A-Za-z0-9_])recommended\b)/i.test(text);
}

function assignUniqueNativeQuestionIds(rawList: readonly unknown[]): string[] {
  const used = new Set<string>();
  const ids: string[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const candidate = asRecord(rawList[i]) as RawNativeQuestion | null;
    const rawId = candidate ? asString(candidate.id) : "";
    const base = (rawId || String(i)).slice(0, 56);
    let next = base;
    let suffix = 2;
    while (used.has(next)) {
      const tail = `-${suffix}`;
      next = `${base.slice(0, Math.max(1, 64 - tail.length))}${tail}`;
      suffix += 1;
    }
    used.add(next);
    ids.push(next);
  }
  return ids;
}

function findRawNativeQuestionEntry(
  rawInput: unknown,
  questionId: string,
  index: number,
): RawNativeQuestion | null {
  const input = asRecord(rawInput);
  const rawList = input && Array.isArray(input.questions) ? input.questions : [];
  const assignedIds = assignUniqueNativeQuestionIds(rawList);
  for (let i = 0; i < rawList.length; i += 1) {
    const candidate = asRecord(rawList[i]) as RawNativeQuestion | null;
    if (!candidate) continue;
    if (assignedIds[i] === questionId) {
      return candidate;
    }
  }
  if (index >= 0 && index < rawList.length) {
    return asRecord(rawList[index]) as RawNativeQuestion | null;
  }
  return null;
}

/**
 * Resolves the original unmodified question text from a native permission request payload so
 * upstream protocol keys (e.g. Claude Code `AskUserQuestion` `answers[rawQuestion]`) stay intact
 * even after display-time prefix stripping.
 */
export function findRawNativeQuestionTitle(
  rawInput: unknown,
  questionId: string,
  index: number,
): string | null {
  const matched = findRawNativeQuestionEntry(rawInput, questionId, index);
  if (!matched) return null;
  return asString(matched.question) || asString(matched.title) || asString(matched.header) || null;
}

/**
 * Extracts raw unmodified option labels keyed by assigned option letter (`A–H`) from a native
 * permission request payload, matching `parseNativeQuestionRequest` slot assignment exactly.
 */
export function extractRawNativeOptionLabelsByLetter(
  rawInput: unknown,
  questionId: string,
  questionIndex: number,
): Map<string, string> {
  const matched = findRawNativeQuestionEntry(rawInput, questionId, questionIndex);
  const byLetter = new Map<string, string>();
  if (!matched || !Array.isArray(matched.options)) return byLetter;
  for (let j = 0; j < matched.options.length && j < 8; j += 1) {
    const entry = matched.options[j];
    const letter = String.fromCharCode(65 + j);
    if (typeof entry === "string" && entry.trim()) {
      byLetter.set(letter, entry.trim());
    } else {
      const optObj = asRecord(entry) as RawNativeOption | null;
      const rawLabel = optObj ? asString(optObj.label) : "";
      if (rawLabel) byLetter.set(letter, rawLabel);
    }
  }
  return byLetter;
}

function parseRawNativeQuestionRequest(
  request: NativePermissionRequestLike,
): ParsedQuestion[] {
  const input = asRecord(request.input);
  const rawList = input && Array.isArray(input.questions) ? input.questions : [];
  const assignedIds = assignUniqueNativeQuestionIds(rawList);
  const questions: ParsedQuestion[] = [];

  for (let i = 0; i < rawList.length; i++) {
    const raw = asRecord(rawList[i]) as RawNativeQuestion | null;
    if (!raw) continue;
    const id = assignedIds[i]!;
    const title =
      asString(raw.question) ||
      asString(raw.title) ||
      asString(raw.header) ||
      `问题 ${i + 1}`;
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const options: ParsedOption[] = [];

    for (let j = 0; j < rawOptions.length && j < 8; j++) {
      const entry = rawOptions[j];
      const letter = String.fromCharCode(65 + j);
      if (typeof entry === "string" && entry.trim()) {
        const label = entry.trim();
        options.push({
          letter,
          label,
          recommended: hasRecommendedText(label),
        });
      } else {
        const optObj = asRecord(entry) as RawNativeOption | null;
        const label = optObj ? asString(optObj.label) : "";
        if (!label) continue;
        const description = asString(optObj?.description) || undefined;
        options.push({
          letter,
          label,
          ...(description ? { description } : {}),
          recommended:
            hasRecommendedText(label) || (description ? hasRecommendedText(description) : false),
        });
      }
    }

    questions.push({
      id,
      number: i + 1,
      title,
      options,
      multiSelect: raw.multiSelect === true,
      allowCustom: raw.isOther !== false,
    });
  }

  if (questions.length === 0) {
    questions.push({
      id: "0",
      number: 1,
      title: asString(request.description) || asString(request.title) || "等待你回复",
      options: [],
      multiSelect: false,
      allowCustom: true,
    });
  }

  return questions;
}

function normalizeNativeQuestionsForDisplay(
  rawQuestions: readonly ParsedQuestion[],
): ParsedQuestion[] {
  return rawQuestions.map((q, qIndex) => {
    const questionNumber = q.number ?? qIndex + 1;
    return {
      ...q,
      title: stripQuestionNumberPrefix(q.title, questionNumber),
      options: q.options.map((opt) => ({
        ...opt,
        label: stripOptionLetterPrefix(opt.label, opt.letter),
        recommended:
          hasPositiveRecommendedText(opt.label) ||
          (opt.description ? hasPositiveRecommendedText(opt.description) : false),
      })),
    };
  });
}

export function parseNativeQuestionRequest(
  request: NativePermissionRequestLike,
): ParsedQuestion[] {
  return normalizeNativeQuestionsForDisplay(parseRawNativeQuestionRequest(request));
}

export function buildNativeQuestionItem(params: {
  serverId: string;
  hostLabel: string;
  agentId: string;
  workspaceId: string | null;
  agentTitle: string;
  workspaceTitle: string | null;
  provider: string;
  project: ProjectClassification;
  isBot: boolean;
  scheduleId: string | null;
  askedAt: number;
  request: NativePermissionRequestLike;
}): NativeQuestionInboxItem | null {
  if (params.request.kind !== "question") return null;
  const rawQuestions = parseRawNativeQuestionRequest(params.request);
  const questions = normalizeNativeQuestionsForDisplay(rawQuestions);
  const rawInput = asRecord(params.request.input) ?? {};
  // Keep fingerprint anchored to pre-normalization questions so persisted drafts survive upgrades.
  const fingerprint = `native:${params.serverId}:${params.agentId}:${params.request.id}:${fingerprintString(
    JSON.stringify(rawQuestions),
  )}`;

  return {
    fingerprint,
    kind: "native-question",
    serverId: params.serverId,
    hostLabel: params.hostLabel,
    agentId: params.agentId,
    workspaceId: params.workspaceId,
    agentTitle: params.agentTitle,
    workspaceTitle: params.workspaceTitle,
    provider: params.provider,
    projectKey: params.project.key,
    projectLabel: params.project.label,
    projectOrder: params.project.order,
    isBot: params.isBot,
    scheduleId: params.scheduleId,
    askedAt: params.askedAt,
    questions,
    precedingContext: asString(params.request.description),
    replyPromptSummary: "",
    requestId: params.request.id,
    requestName: params.request.name,
    rawInput,
  };
}

export function extractPersistedCodexAsyncQuestions(params: {
  serverId: string;
  hostLabel: string;
  agentId: string;
  workspaceId: string | null;
  agentTitle: string;
  workspaceTitle: string | null;
  provider: string;
  project: ProjectClassification;
  isBot: boolean;
  scheduleId: string | null;
  askedAt: number;
  persistence: unknown;
}): NativeQuestionInboxItem[] {
  const persistenceObj = asRecord(params.persistence);
  const metadataObj = asRecord(persistenceObj?.metadata);
  const rawRecords = Array.isArray(metadataObj?.asyncQuestions) ? metadataObj.asyncQuestions : [];
  const items: NativeQuestionInboxItem[] = [];

  for (const rawRecord of rawRecords) {
    const record = asRecord(rawRecord);
    if (!record || record.resolution !== undefined) continue;
    const itemObj = asRecord(record.item);
    const itemId = asString(itemObj?.id);
    const rawQuestions = Array.isArray(itemObj?.questions) ? itemObj.questions : [];
    if (!itemId || rawQuestions.length === 0) continue;

    const normalizedQuestions = rawQuestions.map((q, index) => {
      const qObj = asRecord(q);
      const qTitle = asString(qObj?.title) || `问题 ${index + 1}`;
      const rawOpts = Array.isArray(qObj?.options) ? qObj.options : [];
      return {
        id: String(index),
        header: `Question ${index + 1}`,
        question: qTitle,
        options: rawOpts
          .filter((opt): opt is string => typeof opt === "string" && opt.trim().length > 0)
          .map((label) => ({ label: label.trim() })),
        isOther: true,
      };
    });

    const syntheticRequest: NativePermissionRequestLike = {
      id: `permission-${itemId}`,
      name: "request_user_input_async",
      kind: "question",
      title: "Question",
      input: { questions: normalizedQuestions },
    };

    const built = buildNativeQuestionItem({
      serverId: params.serverId,
      hostLabel: params.hostLabel,
      agentId: params.agentId,
      workspaceId: params.workspaceId,
      agentTitle: params.agentTitle,
      workspaceTitle: params.workspaceTitle,
      provider: params.provider,
      project: params.project,
      isBot: params.isBot,
      scheduleId: params.scheduleId,
      askedAt: params.askedAt,
      request: syntheticRequest,
    });
    if (built) {
      items.push({ ...built, requiresReloadBeforeRespond: true });
    }
  }

  return items;
}
