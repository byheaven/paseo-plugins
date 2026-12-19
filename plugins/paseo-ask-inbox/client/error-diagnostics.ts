import {
  ERROR_RETRY_WARN_DISK_BYTES,
  formatDiskBytes,
  formatErrorRetryCategoryLabel,
  type ErrorRetrySummary,
} from "../shared/recovery-contract";

export function errorSummaryBadgeText(summary: ErrorRetrySummary | undefined): string | null {
  if (!summary) return null;
  if (summary.disposition === "exhausted") {
    return `已重试 ${summary.attempts}/${summary.maxAttempts}`;
  }
  if (summary.disposition === "low_disk") {
    return typeof summary.diskFreeBytes === "number"
      ? `磁盘仅剩 ${formatDiskBytes(summary.diskFreeBytes)}`
      : "磁盘空间不足";
  }
  if (summary.disposition === "side_effect_blocked") {
    return "含未落盘高风险操作";
  }
  if (summary.disposition === "non_retryable") {
    return "未自动重试";
  }
  return null;
}

export function errorDiagnosticHeadline(summary: ErrorRetrySummary): {
  readonly title: string;
  readonly detail?: string;
  readonly tone: "danger" | "warning";
} {
  if (summary.disposition === "exhausted") {
    return {
      title: `已自动重试 ${summary.attempts}/${summary.maxAttempts} 次仍失败`,
      detail: `错误分类：${formatErrorRetryCategoryLabel(summary.category)}`,
      tone: "danger",
    };
  }
  if (summary.disposition === "low_disk") {
    const free =
      typeof summary.diskFreeBytes === "number"
        ? `当前剩余 ${formatDiskBytes(summary.diskFreeBytes)}`
        : "磁盘剩余空间极低";
    return {
      title: "宿主机磁盘空间不足，已跳过自动重试",
      detail: `${free}，疑似触发 ENOSPC 导致 CLI 退出，建议先清理磁盘后再重试`,
      tone: "warning",
    };
  }
  if (summary.disposition === "side_effect_blocked") {
    return {
      title: "崩溃时存在未落盘高风险操作，已暂停自动重试",
      detail: summary.blockedTool
        ? `涉及工具：${summary.blockedTool}（请先确认外部状态再决定是否继续）`
        : "请先确认外部操作是否已生效再决定是否继续",
      tone: "warning",
    };
  }
  return {
    title: "属于不可自动重试错误，已直接提醒",
    detail: `错误分类：${formatErrorRetryCategoryLabel(summary.category)}`,
    tone: "warning",
  };
}

export function hasLowDiskWarning(summary: ErrorRetrySummary | undefined): boolean {
  return Boolean(
    summary &&
      summary.disposition !== "low_disk" &&
      typeof summary.diskFreeBytes === "number" &&
      summary.diskFreeBytes < ERROR_RETRY_WARN_DISK_BYTES,
  );
}

export interface ResolvedErrorFollowUp {
  readonly text: string;
  readonly capturedComposerPrompt: string | null;
  readonly usedLegacyDraft: boolean;
}

/**
 * Combines the live composer text and any visible stored legacy follow-up draft so what is sent
 * always matches what the UI displays and neither source is silently dropped.
 */
export function resolveErrorActionFollowUp(params: {
  readonly composerPrompt?: string;
  readonly legacyDraftFollowUp?: string;
}): ResolvedErrorFollowUp {
  const rawComposer = params.composerPrompt ?? "";
  const trimmedComposer = rawComposer.trim();
  const trimmedLegacy = (params.legacyDraftFollowUp ?? "").trim();

  if (trimmedComposer && trimmedLegacy) {
    const combined = trimmedComposer.includes(trimmedLegacy)
      ? trimmedComposer
      : `${trimmedLegacy}\n\n${trimmedComposer}`;
    return {
      text: combined,
      capturedComposerPrompt: rawComposer,
      usedLegacyDraft: true,
    };
  }
  if (trimmedComposer) {
    return {
      text: trimmedComposer,
      capturedComposerPrompt: rawComposer,
      usedLegacyDraft: false,
    };
  }
  if (trimmedLegacy) {
    return {
      text: trimmedLegacy,
      capturedComposerPrompt: null,
      usedLegacyDraft: true,
    };
  }
  return {
    text: "",
    capturedComposerPrompt: null,
    usedLegacyDraft: false,
  };
}
