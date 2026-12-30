// Plugin RPC and older hosts can flatten the SDK's transport errors to text.
const transportCode = /^(?:DAEMON_|ECONN|ETIMEDOUT|EPIPE|ENET|EHOST|ENOTFOUND|EAI_AGAIN|UND_ERR_|invalid_response)|TIMEOUT$/i;
const timeoutOrDisconnect = /timed? ?out|deadline exceeded|aborted|disconnect|offline|unreachable|socket|econn|etimedout|enotfound|epipe|\bEOF\b|fetch failed|不可达|断开|离线|超时/i;
const interruptedExchange = /^(?:closed|cancelled|canceled)$|lost (?:reply|response|connection)|no response|broken pipe|\bagent_request_outcome_unknown\b/i;
// A closed provider session or failed provider client can be an explicit refusal.
const transportFailure = /\b(?:connection|transport|network|pipe|stream|channel|daemon client) (?:(?:is|was|has been|unexpectedly) )?(?:closed|lost|dropped|reset|refused|not connected|unavailable|error|failed|failure|disposed)\b/i;

export function isConnectionOrTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    if (["DaemonConnectionError", "DaemonProtocolError", "AbortError", "TimeoutError"].includes(error.name)) {
      return true;
    }
    if ("outcome" in error && error.outcome === "unknown") return true;
    if ("code" in error && transportCode.test(String(error.code))) return true;
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  // An availability probe's diagnostic can mention a timeout inside a completed provider lookup.
  const failure = message.replace(/\. Reason: .+?(?=\. Available providers: )/, "");
  return timeoutOrDisconnect.test(failure) || interruptedExchange.test(failure) || transportFailure.test(failure);
}
