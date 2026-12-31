import { extractParentAgentLink } from "../shared/agent-helpers";
import { hasNoCreditsBurnOptOut, SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY } from "../shared/route-metadata";

export const DEFERRED_DEFAULT = "smart-router.deferredDefaultMode";

const READ_ONLY = /\bread[- ]only\b(?!.{0,2}(?:file|endpoint|field|mode|view|flag|api)\b)|\b(?:do not|don't|never)\s+(?:edit|modify|write)(?:\s+(?:any\s+)?(?:files?|code|anything))?\s*(?:[.,;:!]|$)|只读(?:评审|复审|审核|验证|审计|检查|核验|复核|红队|排查|诊断|分析|[，。 、]|$)|(?:禁止|不得|不要)(?:写入|修改|编辑)(?:文件|代码)?(?:[，。！]|$)/im;
const READ_ONLY_MODE = /(?:^|[.:;!?]\s*|\b(?:in|use|using|stay|remain|work|run|operate|strictly)(?:\s+(?:the|a))?\s+)read[- ]only mode\b|(?:^|[：，。！]|使用|保持|采用|以|全程|进入|切换到|请)\s*只读模式/im;
const REVIEW_ROLE = /^\s*(?:(?:you are(?: dispatched as)?|act as|as)\s+(?:an?\s+)?)?(?:(?:fresh|independent|bounded|read[- ]only|cross[- ]family|pre[- ]code|post[- ]code|multimodal|visual|mandatory|a\/b)[, ]+)*(?:code review|reviewer|verifier|red[- ]team|blind[- ](?:check|test|review)|methodology critique|review(?=\s+(?:this|the)\s+(?:diff|patch|change|pr|code)\b|[:.，。]|$))\b|^(?:请|作为|担任|执行|独立|跨家族|跨模型|只读|\s)*(?:评审|复审|盲测|盲审|红队)/i;

export function isReadOnlyDispatch(title?: string | null, text = ""): boolean {
  return [title ?? "", text].some(value => READ_ONLY.test(value) || READ_ONLY_MODE.test(value)) ||
    /^(?:independent |bounded )?(?:verifier|read[- ]only reviewer)\b/i.test(text.trim());
}

export function isReviewDispatch(title: string | null, text: string): boolean {
  return [title ?? "", text].some(value =>
    REVIEW_ROLE.test(value.trim().replace(/^goal\s*[:：]\s*locked\b[.。:·—\s-]*/i, "").replace(/^\[/, "")));
}

interface Dispatch {
  detached?: boolean;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
}

export function attachedChild(input: Dispatch): boolean {
  return input.detached !== true && extractParentAgentLink(input) !== null;
}

export function requireChildMarker(input: Dispatch, title: string | null, text: string, allChildren?: boolean) {
  if (!attachedChild(input) || hasNoCreditsBurnOptOut(input.metadata, input.labels)) return;
  const markedIntent = /\bno-credits-burn\b(?!["' ]*[:=]\s*["']?(?:0|false)\b)/i;
  // A nonempty first prompt supplies a title even when the host withholds the body.
  // A bare shell with no title, caller or prompt can also be created without a dispatch.
  const controlled = allChildren ?? Boolean(title?.trim() || text || input.labels?.["paseo.parent-server-id"]);
  if (controlled || isReviewDispatch(title, text) || markedIntent.test(text) || markedIntent.test(title ?? "")) {
    throw new Error(
      '子代理缺少计费保护，请在 create_agent 中补上 JSON 对象参数 labels: {"' +
        SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY +
        '":"true"} 后重试（labels 必须是键值均为字符串的普通 JSON 对象，不要传字符串化 JSON 或 null）。',
    );
  }
}
