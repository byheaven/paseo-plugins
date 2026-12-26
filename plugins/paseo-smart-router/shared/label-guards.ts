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
