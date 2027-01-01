import { isDeepStrictEqual } from "node:util";
import type { ProjectedTimelineRow } from "../shared/types";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

const READ_ONLY_CONTENT_TOOLS = new Set([
  "read_file", "read", "view_file", "cat", "grep", "grep_search", "rg", "glob", "find_by_name", "search",
]);

function nonEmptyErrorField(value: unknown): boolean {
  if (typeof value === "string") {
    const t = value.trim().toLowerCase();
    return t.length > 0 && t !== "none" && t !== "null";
  }
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

function failedProtocolOutput(value: unknown, depth = 0): boolean {
  if (!value || depth > 3 || typeof value !== "object") return false;
  const data = record(value);
  if (data.isError === true) return true;
  if (data.isError === false) return false;
  if (nonEmptyErrorField(data.error)) return true;
  for (const key of ["output", "result", "structuredContent"] as const) {
    const child = data[key];
    if (child && typeof child === "object" && failedProtocolOutput(child, depth + 1)) return true;
  }
  return false;
}

function expectedNegative(detail: Record<string, unknown>): boolean {
  if (detail.type !== "shell" || detail.exitCode !== 1 || typeof detail.command !== "string") return false;
  return /^(?:grep|rg|test|diff|cmp|\[|git (?:diff|diff-index) --(?:quiet|exit-code))\s/.test(detail.command.trim()) &&
    !/[;&|\n]/.test(detail.command);
}

export function unresolvedToolFailure(rows: readonly ProjectedTimelineRow[], turnId: string | null) {
  const pending: Array<{ operation: unknown; timestamp: string }> = [];
  for (const { item, turnId: id, timestamp } of rows) {
    if ((id ?? null) !== turnId) continue;
    if (!id && item.type === "user_message") pending.length = 0;
    if (item.type !== "tool_call") continue;
    const call = record(item);
    if (call.status !== "failed" && call.status !== "completed" && call.status !== "error") continue;
    const detail = record(item.detail);
    const input = detail.input ?? call.input ?? call.arguments ?? (detail.type === "shell"
      ? [detail.cwd, detail.command]
      : detail.filePath ?? detail.query ?? detail.url);
    const toolName = String(item.mcp?.tool ?? item.name ?? "").toLowerCase();
    const operation = [item.mcp?.server, item.mcp?.tool ?? item.name, input];
    const commandFailed = detail.type === "shell" && typeof detail.exitCode === "number" && detail.exitCode !== 0;
    const isShellOrRead = detail.type === "shell" || detail.type === "read" || READ_ONLY_CONTENT_TOOLS.has(toolName);
    const explicitTopLevelFail = call.isError === true || nonEmptyErrorField(call.error);
    let failed: boolean;
    if (detail.type === "shell") {
      failed = !expectedNegative(detail) && (call.status !== "completed" || commandFailed || explicitTopLevelFail);
    } else if (isShellOrRead) {
      failed = call.status !== "completed" || explicitTopLevelFail;
    } else {
      const protocolFail = failedProtocolOutput(detail) || failedProtocolOutput(call.result) ||
        failedProtocolOutput(call.output) || failedProtocolOutput(call.structuredContent);
      failed = call.status !== "completed" || explicitTopLevelFail || protocolFail;
    }
    if (failed) {
      pending.push({ operation, timestamp });
    } else if (item.name || item.mcp?.tool) {
      for (let i = pending.length - 1; i >= 0; i--) {
        if (isDeepStrictEqual(pending[i]!.operation, operation)) pending.splice(i, 1);
      }
    }
  }
  return pending[0]?.timestamp ?? null;
}
