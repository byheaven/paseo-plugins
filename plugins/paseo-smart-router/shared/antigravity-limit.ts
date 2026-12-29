import { detectRateLimitStop as detectCommonStop, isVetoedRateLimitFailure } from "./rate-limit";
import { isAntigravityProvider, isPartnerModel } from "./usage-types";

const PREFIX = /^(?:⚠\uFE0F?[ \t]*|\[(?:system |provider )?(?:error|warning)\][ \t]*|(?:(?:api|provider|antigravity|agy) )?(?:error|warning)\s*[:-]\s*|(?:antigravity|agy):\s*)+/i;
const USAGE_LIMIT = /^(?:your )?(?:(5[- ]?h(?:ours?)?|five[- ]?hours?|weekly) +)?(?:(?:third[- ]party|3p|gemini) +)?usage limit(?: (?:has been )?(?:reached|hit|exceeded|exhausted))?(?=$|[.,!:;])/i;
const PROSE = /[`“”「」『』]|\*\*|\]\(|\p{Script=Han}|\b(?:note|tip|example|sample|remember|reminder|means|parser|log|logs|succeeded|completed|explains?|reported|documented|previously|resolved|fixed|recovered|tested|should|would|could|might|however|but)\b/iu;
const NON_QUOTA = /\b(?:credits?|billing|payment|upgrade|auth(?:entication|orization)?|unauthenticated|forbidden|permission|login|sign[ -]?in|context|401|402|403)\b|(?:auth|credit|billing|context|permission)_/i;

function diagnosticLine(text: string): string | null {
  const line = text.replace(/^(?:\r?\n)+/, "").trimEnd();
  return !line || line.length > 240 || /[\r\n]/.test(line) || PROSE.test(line) ? null : line;
}

// Normalize provider wording before the shared assistant-start gate and duration parser.
export function antigravityUsageLimit(text: string): string | null {
  const notice = text.replace(/\r?\n(?=resets? (?:in|after) \d)/i, " ");
  const message = diagnosticLine(notice)?.replace(PREFIX, "");
  const match = message?.match(USAGE_LIMIT);
  if (!message || !match) return null;
  const suffix = message.slice(match[0].length);
  if (/limit$/i.test(match[0]) && !PREFIX.test(text.trim())) return null;
  if (suffix && !/^[.,!:;](?:$| +(?:switch|use gemini|you can switch|wait|resets?|quota refreshes|try again|retry|please|your limit|available)\b)/i.test(suffix)) return null;
  const kind = !match[1] ? "usage" : /^weekly$/i.test(match[1]) ? "weekly" : "5-hour";
  return kind + " limit reached" + suffix.replace(/quota refreshes (in|after) /i, "resets $1 ");
}

export function detectRateLimitStop(input: Parameters<typeof detectCommonStop>[0] & { provider?: string }) {
  if (input.provider && !isAntigravityProvider(input.provider)) return detectCommonStop(input);
  const canonical = antigravityUsageLimit(input.closingAssistantText);
  if (!canonical) return detectCommonStop(input);
  const stop = detectCommonStop({ ...input, closingAssistantText: canonical });
  return stop && !stop.structured ? { ...stop, message: input.closingAssistantText.trim() } : stop;
}

export function isAntigravityProbeWarning(text: string): boolean {
  const line = diagnosticLine(text);
  if (!line || !PREFIX.test(line) || /\b(?:if|when|unless)\b/i.test(line)) return false;
  const message = line.replace(PREFIX, "");
  // A warning icon alone is common in advice. Require a provider-style refusal or a timed retry.
  const allowance = /^(?:(?:your|this|the|current|third[- ]party|3p|partner|gemini|weekly|daily|5[- ]?hour|model|usage|request|token) +)*(?:capacity|quota|allowance|limit|budget|pool)\b/i;
  const exhausted = /\b(?:exhausted|depleted|spent|exceeded|reached|paused|throttled|used up|empty|consumed|drained|run out)\b/i;
  const depleted = /^you(?:['’]ve| have) (?:used (?:up|all)|run out of|exhausted|spent all)\b.{0,40}\b(?:capacity|quota|allowance|requests|tokens|budget)\b/i;
  const interruption = /^(?:(?:your|this|the) +)?(?:model(?: access)?|requests?|usage|service|provider|access|tokens?)\b.{0,36}\b(?:paused|unavailable|suspended|blocked|disabled|throttled|halted|restricted)\b/i;
  const retry = /\b(?:until (?:the )?(?:next )?(?:refresh|reset|cycle)|(?:try again|retry|resets?|refreshes) (?:in|after) \d)/i;
  if (USAGE_LIMIT.test(message)) return retry.test(message);
  return (allowance.test(message) && (exhausted.test(message) || retry.test(message))) ||
    depleted.test(message) || (interruption.test(message) && retry.test(message));
}

export function isAntigravityNoticeForModel(
  text: string, model: string | null, errors: readonly string[], requireKnownPool = false,
): boolean {
  const partner = isPartnerModel(model);
  const gemini = /\bgemini\b/i.test(model ?? "");
  if (requireKnownPool && !partner && !gemini) return false;
  if (!partner && /\b(?:third[- ]party|3p|partner)\b/i.test(text)) return false;
  if ((!gemini || partner) && /\bgemini (?:usage|limit|quota|allowance|capacity|pool)\b/i.test(text)) return false;
  return !isVetoedRateLimitFailure({ message: text, errorMessages: errors }) &&
    ![text, ...errors].some(message => NON_QUOTA.test(message));
}
