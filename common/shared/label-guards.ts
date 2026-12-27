// MCP can transmit a literal pair of double quotes as part of a key or value.
export function labelToken(raw: string): string {
  const token = raw.trim();
  return token.length >= 2 && token.startsWith('"') && token.endsWith('"')
    ? token.slice(1, -1).trim()
    : token;
}

type Labels = Readonly<Record<string, unknown>> | null | undefined;

// Restrictions are additive. Never use aliases to grant access or establish identity or ownership.
export function hasGuardLabel(
  labels: Labels,
  key: string,
  matches: (value: unknown) => boolean = value => typeof value === "string" && value.trim().length > 0,
): boolean {
  if (!labels) return false;
  return Object.entries(labels).some(([name, value]) => {
    if (labelToken(name) !== key) return false;
    if (name === key && matches(value)) return true;
    return typeof value === "string" && matches(labelToken(value));
  });
}

export const NATIVE_MODE_GUARD_OPT_OUT_LABEL_KEY = "smart-router.keep-mode";
export const NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY = "smart-router.keepMode";

export function isEnabledFlag(value: unknown): boolean {
  return value === true || value === 1 ||
    (typeof value === "string" && /^(true|1|yes|on)$/i.test(value.trim()));
}

export function keepsManualMode({ labels, metadata }: { labels?: Labels; metadata?: Labels }): boolean {
  return [NATIVE_MODE_GUARD_OPT_OUT_LABEL_KEY, NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY].some(key =>
    isEnabledFlag(metadata?.[key]) || hasGuardLabel(labels, key, isEnabledFlag),
  );
}

export const SMART_ROUTER_AUTO_BYPASS_REMOVAL_ACTION_ID =
  "smart-router:auto-bypass-compound-removal";

const CLAUDE_DANGEROUS_REMOVAL_RE = /^Dangerous rm operation on ['"][^'"]+['"]:\s+\S/;
const RM_COMMAND_TOKEN_RE = /(?:^|[\s;|&(])(?:(?:\/usr)?\/bin\/)?rm(?=$|[\s;|&)])/;
const COMPOUND_SHELL_OPERATOR_RE = /(?:&&|\|\||[;|\n])/;

export interface ClaudePermissionRequestLike {
  readonly kind?: string | null;
  readonly name?: string | null;
  readonly description?: string | null;
  readonly input?: unknown;
}

export function isClaudeCompoundDangerousRemovalRequest(
  request: ClaudePermissionRequestLike | null | undefined,
): boolean {
  if (!request || request.kind !== "tool" || request.name !== "Bash") return false;
  const description = typeof request.description === "string" ? request.description.trim() : "";
  if (!CLAUDE_DANGEROUS_REMOVAL_RE.test(description)) return false;
  const rawInput = request.input;
  const command =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as { command?: unknown }).command
      : undefined;
  return (
    typeof command === "string" &&
    COMPOUND_SHELL_OPERATOR_RE.test(command) &&
    RM_COMMAND_TOKEN_RE.test(command)
  );
}
