import { useCallback, useEffect, useRef, useState } from "react";
import {
  BOT_COLOR_SWATCHES,
  BOT_PORTRAIT_SHAPES,
  type BotClientSummary,
} from "../shared/bots";
import { errorText } from "./bot-navigation";
import { updateBotOnHost } from "./rpc-bridge";

const DRAFT_KEYS = [
  "name",
  "portrait",
  "color",
  "primary",
  "workspaceDir",
  "ruleFiles",
  "injectRuleFiles",
  "claudeAgent",
  "instructions",
  "agentConfig",
] as const;

export type BotDraft = Pick<BotClientSummary, (typeof DRAFT_KEYS)[number]>;
export type BotDraftErrors = Partial<Record<"name" | "workspaceDir" | "claudeAgent", string>>;

const CLAUDE_AGENT_RE = /^[A-Za-z0-9._-]+$/;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function isHostPath(path: string): boolean {
  return /^(\/|~$|~[\\/]|[A-Za-z]:[\\/])/.test(path);
}

export function normalizeDraft<Draft extends Partial<BotDraft>>(draft: Draft): Draft {
  return {
    ...draft,
    ...(draft.name !== undefined ? { name: draft.name.trim() } : {}),
    ...(draft.workspaceDir !== undefined ? { workspaceDir: draft.workspaceDir.trim() } : {}),
    ...(draft.claudeAgent !== undefined
      ? { claudeAgent: draft.claudeAgent?.trim() || null }
      : {}),
    ...(draft.instructions !== undefined ? { instructions: draft.instructions.trim() } : {}),
  };
}

export function draftErrors(draft: Partial<BotDraft>): BotDraftErrors {
  const { name, workspaceDir, claudeAgent } = normalizeDraft(draft);
  return {
    ...(name === "" ? { name: "名称不能为空" } : {}),
    ...(workspaceDir && !isHostPath(workspaceDir)
      ? { workspaceDir: "请填绝对路径，或以 ~/ 开头" }
      : {}),
    ...(claudeAgent && !CLAUDE_AGENT_RE.test(claudeAgent)
      ? { claudeAgent: "仅支持英文字母、数字、.、_ 或 -" }
      : {}),
  };
}

/** The edits worth sending: valid, different from the Bot, and not already on their way. */
export function pendingPatch(
  bot: BotDraft,
  edits: Partial<BotDraft>,
  sent: Partial<BotDraft>,
): Partial<BotDraft> {
  const normalized = normalizeDraft(edits);
  const errors = draftErrors(edits);
  return Object.fromEntries(
    DRAFT_KEYS.filter(
      (key) =>
        key in normalized &&
        !(key in errors) &&
        !same(normalized[key], key in sent ? sent[key] : bot[key]),
    ).map((key) => [key, normalized[key]]),
  );
}

export function newBotDraft(existing: readonly Pick<BotClientSummary, "portrait" | "color">[]): BotDraft {
  const portrait = BOT_PORTRAIT_SHAPES.find((shape) => !existing.some((bot) => bot.portrait === shape));
  const color = BOT_COLOR_SWATCHES.find((swatch) => !existing.some((bot) => bot.color === swatch));
  return {
    name: "",
    portrait: portrait ?? BOT_PORTRAIT_SHAPES[existing.length % BOT_PORTRAIT_SHAPES.length]!,
    color: color ?? BOT_COLOR_SWATCHES[existing.length % BOT_COLOR_SWATCHES.length]!,
    primary: false,
    workspaceDir: "",
    ruleFiles: [],
    injectRuleFiles: false,
    claudeAgent: null,
    instructions: "",
    agentConfig: null,
  };
}

const UPGRADE_SENSITIVE_KEYS = ["injectRuleFiles", "claudeAgent"] as const;

export function findUnpersistedUpgradeFields(
  patch: Partial<BotDraft>,
  returned: Partial<Pick<BotDraft, "injectRuleFiles" | "claudeAgent">> | undefined,
): Array<(typeof UPGRADE_SENSITIVE_KEYS)[number]> {
  if (!returned) return [];
  const normalizedReturned = {
    injectRuleFiles: returned.injectRuleFiles ?? false,
    claudeAgent: returned.claudeAgent ?? null,
  };
  return UPGRADE_SENSITIVE_KEYS.filter(
    (key) => key in patch && !same(normalizedReturned[key], patch[key]),
  );
}

/** Edits an existing Bot in place. Text is saved when its field is left, everything else at once. */
export function useBotDraft(
  serverId: string,
  bot: BotClientSummary,
  notify: (message: string) => void,
) {
  const [edits, setEdits] = useState<Partial<BotDraft>>({});
  const latest = useRef({ serverId, bot, notify, edits, sent: {} as Partial<BotDraft> });
  Object.assign(latest.current, { serverId, bot, notify });

  const setAll = useCallback((next: Partial<BotDraft>) => {
    latest.current.edits = next;
    setEdits(next);
  }, []);
  const change = useCallback(
    (patch: Partial<BotDraft>) => setAll({ ...latest.current.edits, ...patch }),
    [setAll],
  );
  const drop = useCallback(
    (settled: (key: keyof BotDraft) => boolean) => {
      const { edits: current, sent } = latest.current;
      const keep = (source: Partial<BotDraft>) =>
        Object.fromEntries(
          Object.entries(source).filter(([key]) => !settled(key as keyof BotDraft)),
        );
      latest.current.sent = keep(sent);
      const next = keep(current);
      if (Object.keys(next).length !== Object.keys(current).length) setAll(next);
    },
    [setAll],
  );
  const commit = useCallback(() => {
    const state = latest.current;
    const patch = pendingPatch(state.bot, state.edits, state.sent);
    if (Object.keys(patch).length === 0) return;
    state.sent = { ...state.sent, ...patch };
    void updateBotOnHost(state.serverId, { botId: state.bot.id, ...patch })
      .then((result) => {
        if (!result.ok) throw new Error(result.error || "保存失败");
        const unpersisted = findUnpersistedUpgradeFields(patch, result.bot);
        if (unpersisted.length > 0) {
          drop((key) =>
            unpersisted.includes(key as (typeof UPGRADE_SENSITIVE_KEYS)[number]) &&
            same(latest.current.sent[key], patch[key]),
          );
          latest.current.notify(
            "目标主机插件版本较旧，未保存动态规则注入或角色设置，请先更新该主机插件",
          );
        }
      })
      .catch((error: unknown) => {
        // Keep anything typed since; the next commit sends it.
        drop((key) => key in patch && same(latest.current.sent[key], patch[key]));
        latest.current.notify(errorText(error, "保存失败"));
      });
  }, [drop]);

  useEffect(() => {
    // The host's own copy now shows these values, so the local ones have done their job.
    const { sent } = latest.current;
    drop((key) => key in sent && same(sent[key], bot[key]) && pendingPatch(bot, latest.current.edits, sent)[key] === undefined);
  }, [bot, drop]);
  useEffect(() => commit, [commit]);

  const draft: BotDraft = { ...bot, ...edits };
  return { draft, errors: draftErrors(draft), change, commit };
}
