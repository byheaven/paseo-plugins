import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { extractParentAgentLink } from "../shared/agent-helpers";
import { hasGuardLabel } from "../shared/label-guards";
import { hasNoCreditsBurnOptOut } from "../shared/route-metadata";
import type { RoutingPolicyConfig } from "../shared/settings";
import { attachedChild, isReviewDispatch } from "./dispatch-guard";
import { resolvePluginDataDir } from "./paths";
import { PromptChecker, type CheckerConfig } from "./prompt-checker";

type Paseo = PluginHandlerContext["paseo"];
type Handle = ReturnType<Paseo["agents"]["ref"]>;
type Message = NonNullable<ToolCallTimelineItem["agentMessage"]> & { remoteInitial?: boolean; firstMessage?: boolean };

const READBACK = "auth_write_missing_positive_readback";
const SCOPE = "unlocated_write_scope_lock";
const QUOTE = "parent_quote_attribution_mismatch";
const REVIEW = "review_envelope_spoiler";
const DESIGN = "open_design_example_contamination";
const PRESCRIPTION = "dispatcher_over_prescription";
const hints = {
  [READBACK]: "补验登录后写入成功，再独立回读保存结果",
  [SCOPE]: "先定位根因，再限定可改文件",
  [QUOTE]: "核对用户原话，分清授权与执行选择",
  [REVIEW]: "给评审原始材料，留出独立判断空间",
  [DESIGN]: "开放探索先去掉预设示例和风格暗示",
  [PRESCRIPTION]: "保留用户指定的做法、并发限制和安全检查，让接单人自行判断实现与验收细节",
};

export function planCheck(
  title: string | null,
  text: string,
  dispatch: boolean,
  parent: boolean,
  labels?: Readonly<Record<string, unknown>> | null,
) {
  const review = dispatch && isReviewDispatch(title, text, labels);
  const open = dispatch && [title, text].some(value => /^(?:goal\s*[:：]\s*open\b|(?:open )?design exploration\b|开放设计|设计探索)/i.test(value?.trim() ?? ""));
  const receipt = !dispatch && /\b(?:receipt|verdict|verified|deployed|ready to (?:ship|merge|release)|passed)\b|回执|已完成|验收通过|交付完成|已验证|已上线/i.test(text);
  const kind = receipt ? "receipt" : open && review ? "unknown" : open ? "open_dispatch" :
    review ? "verifier_dispatch" : dispatch && /^goal\s*[:：]\s*locked\b/i.test(text.trim()) ? "dispatch" : "unknown";
  const predicates = [READBACK, SCOPE];
  if (parent && dispatch) predicates.push(QUOTE);
  const shadow: string[] = [];
  if (kind === "verifier_dispatch") predicates.push(REVIEW);
  if (kind === "open_dispatch") predicates.push(DESIGN);
  if (kind === "unknown") {
    shadow.push(REVIEW, DESIGN);
    predicates.push(...shadow);
  }
  if (dispatch) predicates.push(PRESCRIPTION);
  const writeReceipt = receipt && /\b(?:auth(?:enticated|entication|orized|orization)?|log[ -]?in|guest|401|403|post|put|patch|create|edit|save|bookmark|favorite|update|delete|persist\w*)\b|登录|收藏|保存|创建|修改|删除|写入|鉴权/i.test(text);
  return { kind, writeReceipt, predicates, shadow };
}

export function classify(plan: ReturnType<typeof planCheck>, probs: Record<string, number>) {
  // Older local adapters omit the new question. Preserve their other checks during rollout.
  const predicates = plan.predicates.filter(p => p !== PRESCRIPTION || Object.hasOwn(probs, p));
  if (predicates.some(p => !Number.isFinite(probs[p]) || probs[p] < 0 || probs[p] > 1)) return;
  const scores = Object.fromEntries(predicates.map(p => [p, probs[p]]));
  const hits = predicates.filter(p => scores[p] >= 0.85);
  // A guessed write lock is also over-prescription. Report the more specific remedy once.
  const warnings = hits.filter(p => !plan.shadow.includes(p) && (p !== PRESCRIPTION || !hits.includes(SCOPE)));
  const shadow = hits.filter(p => plan.shadow.includes(p));
  return { warnings, shadow, scores };
}

function within(path: string, roots: string[]) {
  const canonical = normalize(path).normalize("NFC").toLowerCase();
  return roots.some(root => {
    const base = normalize(root).normalize("NFC").toLowerCase().replace(/\/+$/, "");
    return canonical === base || canonical.startsWith(base + sep);
  });
}

async function allowed(path: string, config: CheckerConfig, local = true) {
  if (!isAbsolute(path) || within(path, config.skipPaths)) return false;
  const resolved = local ? await realpath(path) : path;
  return within(resolved, config.allowedRoots) && !within(resolved, config.skipPaths);
}

export async function turnMessage(handle: Handle, turnId: string | null, parentId?: string | null, hostId?: string, current?: () => boolean): Promise<Message | undefined> {
  if (!turnId) return;
  const page = await handle.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  if (page.error || page.gap || page.staleCursor || current?.() === false) return;
  for (const row of page.entries) {
    if (row.turnId !== turnId) continue;
    const item = row.item;
    if (item.type === "user_message") {
      // Remote MCP creates are stored as an unattributed first user row. Subsequent user
      // messages (including on a child tab) are never dispatches.
      if (!parentId || item.author || row.seqStart !== 1 || !item.text.trim()) return;
      const parent = extractParentAgentLink((await handle.refresh())?.agent ?? {});
      if (parent?.parentAgentId !== parentId || !parent.parentServerId || parent.parentServerId === hostId) return;
      return { event: "message", remoteInitial: true, sender: { id: parentId, serverId: parent.parentServerId }, text: item.text };
    }
    if (item.type === "tool_call" && item.agentMessage) {
      const message = item.agentMessage;
      if (message.event !== "message" || !message.sender.id || !message.text.trim()) return;
      return row.seqStart === 1 ? { ...message, firstMessage: true } : message;
    }
  }
}

async function parentTurn(handle: Handle, text: string, target: string, remoteHost?: string) {
  const page = await handle.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  if (page.error || page.gap || page.staleCursor) return;
  // The host trims the initial prompt at delivery. Require the same dispatch in the user turn.
  // A nearby message in another turn cannot prove attribution.
  const calls = page.entries.filter(({ item }) => {
    if (item.type !== "tool_call" || item.mcp?.server !== "paseo" || item.detail.type !== "unknown") return false;
    const args = item.detail.input as Record<string, unknown> | null;
    if (!args || (remoteHost && args.serverId !== remoteHost)) return false;
    if (item.mcp.tool === "create_agent") {
      return typeof args.initialPrompt === "string" && args.initialPrompt.trim() === text.trim();
    }
    return !remoteHost && item.mcp.tool === "send_agent_prompt" && args.agentId === target &&
      typeof args.prompt === "string" && args.prompt.trim() === text.trim();
  });
  if (calls.length !== 1 || !calls[0].turnId) return;
  const users = page.entries.filter(row => row.turnId === calls[0].turnId && row.item.type === "user_message" &&
    row.seqEnd < calls[0].seqStart);
  const item = users[0]?.item;
  return { quote: users.length === 1 && item?.type === "user_message" && item.text.trim() ? item.text : undefined };
}

export const isPromptGuardProbeLabel = (labels?: Readonly<Record<string, string>> | null) =>
  hasGuardLabel(labels, "smart-router.prompt-guard-probe", (value) => value === "true");

export class PromptGuard {
  private observeEpoch: AbortController | undefined = new AbortController();

  constructor(
    readonly checker = new PromptChecker(),
    private readonly dir = resolvePluginDataDir(),
  ) {}

  get isDispatchObserveActive(): boolean {
    return this.checker.active && !!this.observeEpoch;
  }

  // An off/on cycle can keep the same checker process and expiration throughout.
  sync(policy?: RoutingPolicyConfig["promptGuard"]) {
    if (policy?.enabled && policy.dispatchObserve !== false) {
      this.observeEpoch ??= new AbortController();
    } else {
      this.observeEpoch?.abort();
      this.observeEpoch = undefined;
    }
    return this.checker.sync(policy);
  }

  private observation() {
    const signal = this.observeEpoch?.signal;
    if (!signal) return;
    const generation = this.checker.configGeneration;
    return { signal, stillActive: () => !signal.aborted && generation === this.checker.configGeneration };
  }

  async observeTurn(
    paseo: Paseo, hostId: string, agent: PluginHookAgent, turnId: string,
    pending?: Promise<Message | undefined>,
  ) {
    const observation = this.observation();
    if (!observation || !this.checker.active) return;
    const message = await (pending ??
      turnMessage(paseo.agents.ref(agent.id), turnId, agent.parentAgentId, hostId, observation.stillActive));
    if (message && observation.stillActive()) await this.observe(paseo, hostId, agent, turnId, message);
  }

  private log(row: Record<string, unknown>) {
    const line = JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n";
    void mkdir(this.dir, { recursive: true, mode: 0o700 })
      .then(() => appendFile(join(this.dir, "prompt-guard.jsonl"), line, { mode: 0o600 }))
      .catch(() => {});
  }

  admission(request: PluginSessionOpenRequest) {
    if (this.checker.active && request.reason === "create" && attachedChild(request)) {
      this.log({ event: "admission", missing: !hasNoCreditsBurnOptOut(request.metadata, request.labels),
        probe: isPromptGuardProbeLabel(request.labels) });
    }
  }

  async observe(paseo: Paseo, hostId: string, agent: PluginHookAgent, turnId: string, message: Message) {
    const config = this.checker.local;
    if (!config) return;
    const start = Date.now();
    const handle = paseo.agents.ref(agent.id);
    const observation = this.observation();
    if (!observation) return;
    const { signal, stillActive } = observation;
    const receiver = (await handle.refresh())?.agent;
    if (!stillActive() || !receiver || receiver.archivedAt) return;
    if (!await allowed(agent.cwd, config) || !stillActive()) return;
    const link = extractParentAgentLink(receiver);
    const fromParent = link?.parentAgentId === message.sender.id;
    const source = message.sender.serverId ?? (fromParent ? link.parentServerId : null);
    // A detached launch can still carry an authenticated message envelope. It has no billing link.
    let dispatch = fromParent || /^goal\s*[:：]\s*(?:locked|open)\b/i.test(message.text.trim());
    const peer = !source || source === hostId ? paseo : await paseo.hosts.client(source);
    const text = message.text;
    const tags = Object.entries(receiver.labels ?? {}).flat();
    let parent: string | undefined;
    let probe = isPromptGuardProbeLabel(receiver.labels);
    try {
      if (!stillActive()) return;
      const senderHandle = peer.agents.ref(message.sender.id);
      const sender = (await senderHandle.refresh())?.agent;
      if (!stillActive() || !sender) return;
      if (!await allowed(sender.cwd, config, peer === paseo) || !stillActive()) return;
      probe ||= isPromptGuardProbeLabel(sender.labels);
      tags.push(sender.title ?? "", sender.cwd, ...Object.entries(sender.labels ?? {}).flat());
      for (const [api, workspaceId] of [[paseo, agent.workspaceId], [peer, sender.workspaceId]] as const) {
        if (!workspaceId) return;
        const workspace = await api.workspaces.ref(workspaceId).refresh();
        if (!stillActive() || !workspace) return;
        if (!await allowed(workspace.workspaceDirectory, config, api === paseo) || !stillActive()) return;
        tags.push(workspace.title ?? "", workspace.workspaceDirectory);
      }
      if (dispatch || (message.firstMessage && extractParentAgentLink(sender)?.parentAgentId !== agent.id)) {
        const turn = await parentTurn(senderHandle, text, agent.id, message.remoteInitial ? hostId : undefined).catch(() => undefined);
        if (!stillActive()) return;
        if (message.remoteInitial && !turn) return;
        dispatch ||= Boolean(turn);
        parent = turn?.quote;
      } else if (message.remoteInitial) return;
    } finally {
      if (peer !== paseo) void peer.dispose().catch(() => {});
    }
    if (!stillActive()) return;
    const plan = planCheck(agent.title, text, dispatch, Boolean(parent), receiver.labels);
    const ref = createHash("sha256").update(agent.id + "\n" + turnId).digest("hex").slice(0, 16);
    const base = { event: "check", ref, kind: plan.kind, writeReceipt: plan.writeReceipt,
      probe };
    if (this.checker.local !== config) return;
    const request = {
      id: randomUUID(), deadline: (start + 1500) / 1000, kind: plan.kind, predicates: plan.predicates,
      target_text: text, parent_text: parent, workspace_path: agent.cwd, title: agent.title ?? "", tags,
      signal,
    };
    const answer = await this.checker.check(request);
    const elapsedMs = Date.now() - start;
    const result = answer.status === "ok" && answer.probs && elapsedMs <= 1500 && this.checker.local === config
      ? classify(plan, answer.probs) : undefined;
    let notice: "appended" | "failed" | undefined;
    if (result?.warnings.length) {
      const hint = result.warnings.map(key => hints[key as keyof typeof hints]).join("；");
      try {
        if (!stillActive()) return;
        await handle.timeline.append({ type: "plugin", kind: "prompt-guard", version: 1, id: ref, data: { hint } });
        notice = "appended";
      } catch {
        notice = "failed";
      }
    }
    if (!stillActive()) return;
    this.log({ ...base, elapsedMs, status: result ? "ok" : answer.status === "ok" ? "invalid" : answer.status, ...result, notice });
  }
}
