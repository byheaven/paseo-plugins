import { extractParentAgentLink, PARENT_SERVER_ID_LABEL_KEY } from "../shared/agent-helpers";
import { PARENT_AGENT_ID_LABEL_KEY } from "../shared/bot-identity";
import { hasGuardLabel } from "../shared/label-guards";

export const DEFERRED_DEFAULT = "smart-router.deferredDefaultMode";
export const WORKFLOW_ACCESS_LABEL_KEY = "workflow.access";
export const WORKFLOW_ROLE_LABEL_KEY = "workflow.role";

const READ_ONLY_ACCESS_VALUES = new Set(["ro", "read-only", "readonly"]);
const REVIEW_ROLE_VALUES = new Set(["verifier", "reviewer", "judge"]);

const READ_ONLY = /\bread[- ]only\b(?!.{0,2}(?:file|endpoint|field|mode|view|flag|api)\b)|\b(?:do not|don't|never)\s+(?:edit|modify|write)(?:\s+(?:any\s+)?(?:files?|code|anything))?\s*(?:[.,;:!]|$)|只读(?:评审|复审|审核|验证|审计|检查|核验|复核|红队|排查|诊断|分析|[，。 、]|$)|(?:禁止|不得|不要)(?:写入|修改|编辑)(?:文件|代码)?(?:[，。！]|$)/im;
const READ_ONLY_MODE = /(?:^|[.:;!?]\s*|\b(?:in|use|using|stay|remain|work|run|operate|strictly)(?:\s+(?:the|a))?\s+)read[- ]only mode\b|(?:^|[：，。！]|使用|保持|采用|以|全程|进入|切换到|请)\s*只读模式/im;
const REVIEW_ROLE = /^\s*(?:(?:you are(?: dispatched as)?|act as|as)\s+(?:an?\s+)?)?(?:(?:fresh|independent|bounded|read[- ]only|cross[- ]family|pre[- ]code|post[- ]code|multimodal|visual|mandatory|a\/b)[, ]+)*(?:code review|reviewer|verifier|red[- ]team|blind[- ](?:check|test|review)|methodology critique|review(?=\s+(?:this|the)\s+(?:diff|patch|change|pr|code)\b|[:.，。]|$))\b|^(?:请|作为|担任|执行|独立|跨家族|跨模型|只读|\s)*(?:评审|复审|盲测|盲审|红队)/i;

type GuardLabels = Readonly<Record<string, unknown>> | null | undefined;

function hasReadOnlyAccessLabel(labels?: GuardLabels): boolean {
  return hasGuardLabel(
    labels,
    WORKFLOW_ACCESS_LABEL_KEY,
    (value) => typeof value === "string" && READ_ONLY_ACCESS_VALUES.has(value.trim().toLowerCase()),
  );
}

function hasReviewRoleLabel(labels?: GuardLabels): boolean {
  return hasGuardLabel(
    labels,
    WORKFLOW_ROLE_LABEL_KEY,
    (value) => typeof value === "string" && REVIEW_ROLE_VALUES.has(value.trim().toLowerCase()),
  );
}

// Restrictions are additive: workflow.access=rw, missing, malformed, or conflicting labels never relax text checks.
export function isReadOnlyDispatch(title?: string | null, text = "", labels?: GuardLabels): boolean {
  return (
    hasReadOnlyAccessLabel(labels) ||
    hasReviewRoleLabel(labels) ||
    [title ?? "", text].some((value) => READ_ONLY.test(value) || READ_ONLY_MODE.test(value)) ||
    /^(?:independent |bounded )?(?:verifier|read[- ]only reviewer)\b/i.test(text.trim())
  );
}

export function isReviewDispatch(title: string | null, text: string, labels?: GuardLabels): boolean {
  return (
    hasReviewRoleLabel(labels) ||
    [title ?? "", text].some((value) =>
      REVIEW_ROLE.test(value.trim().replace(/^goal\s*[:：]\s*locked\b[.。:·—\s-]*/i, "").replace(/^\[/, "")),
    )
  );
}

interface Dispatch {
  detached?: boolean;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
}

export function attachedChild(input: Dispatch): boolean {
  return (
    input.detached !== true &&
    (extractParentAgentLink(input) !== null || hasGuardLabel(input.labels, PARENT_AGENT_ID_LABEL_KEY))
  );
}

export function shouldAutoProtectChildBilling(
  input: Dispatch,
  title: string | null,
  text: string,
  allChildren?: boolean,
): boolean {
  if (!attachedChild(input)) return false;
  const markedIntent = /\bno-credits-burn\b(?!["' ]*[:=]\s*["']?(?:0|false)\b)/i;
  // Preserve 3-state `policy.requireChildBillingProtection`: `true` covers every attached child
  // including bare shells, `undefined` covers controlled dispatches (title/prompt/cross-host parent)
  // plus reviews/marked intent, and `false` narrows auto-protection to reviews and marked intent.
  const controlled =
    allChildren ?? Boolean(title?.trim() || text || hasGuardLabel(input.labels, PARENT_SERVER_ID_LABEL_KEY));
  return Boolean(
    controlled ||
    isReviewDispatch(title, text, input.labels) ||
    markedIntent.test(text) ||
    markedIntent.test(title ?? ""),
  );
}
