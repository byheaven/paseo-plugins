export function isUnsupportedRpcError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  if (/\b(?:unknown (?:host|server)|(?:host|server) (?:not found|not registered))\b/i.test(msg)) return false;
  return /unknown|not found|not registered|unsupported|no handler/i.test(msg);
}
