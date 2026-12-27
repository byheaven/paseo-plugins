import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  botDisplayName,
  botGroupKey,
  isHiddenHelperAgent,
  isLiveBotChat,
  residentBot,
} from "../shared/bot-identity";
import { isCodexFamily, type ProviderRuntimeMeta } from "../shared/provider-family";
import type { SmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { readRegularNonSymlinkFileDetailed } from "./isolated-home-guard";
import { resolvePluginDataDir } from "./paths";

type Paseo = PluginHandlerContext["paseo"];
type ListedAgent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

export const CODEX_RESET_CREDIT_REMINDER_FILENAME = "codex-reset-credit-reminders.json";

const STAGE_72H_MS = 72 * 3_600_000;
const STAGE_24H_MS = 24 * 3_600_000;
const PRUNE_EXPIRED_AFTER_MS = 7 * 24 * 3_600_000;
const MAX_AGENT_LIST_PAGES = 20;

export type ResetCreditReminderStage = "72h" | "24h";

const reminderLedgerEntrySchema = z.object({
  status: z.enum(["claimed", "confirmed", "uncertain", "superseded"]),
  messageId: z.string(),
  expiresAtIso: z.string(),
  stage: z.enum(["72h", "24h"]),
  count: z.number().int().min(1),
  claimedAtMs: z.number(),
  confirmedAtMs: z.number().optional(),
});

const reminderLedgerSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), reminderLedgerEntrySchema).default({}),
  updatedAt: z.string().optional(),
});

export type ResetCreditReminderLedger = z.output<typeof reminderLedgerSchema>;

export interface PlannedResetCreditReminder {
  ledgerKey: string;
  supersededKeys: string[];
  messageId: string;
  providerId: string;
  slotLabel: string;
  accountKey: string;
  stage: ResetCreditReminderStage;
  expiresAtIso: string;
  remainingHours: number;
  creditCount: number;
  totalAvailableCount: number;
}

export function hashResetCreditLedgerKey(
  accountKey: string,
  expiresAtIso: string,
  stage: ResetCreditReminderStage,
): string {
  return createHash("sha256")
    .update(`${accountKey}|${expiresAtIso}|${stage}`)
    .digest("hex")
    .slice(0, 24);
}

/**
 * Pure planner for expiring Codex free reset credits (`72h` and `24h` stages).
 * - Aggregates multiple credits sharing `(accountKey, expiresAtIso)` into one reminder.
 * - On late first refresh at `<= 24h`, schedules only `24h` and marks `72h` superseded.
 * - Silent when `availableCount === 0`, `credits === null`, or no credit has an expiry timestamp.
 * - Never triggers redemption (`consume`).
 */
export function planResetCreditReminders(params: {
  reports: readonly NormalizedUsageReport[];
  providerMeta: readonly ProviderRuntimeMeta[];
  getAccountKey: (providerId: string) => string | null;
  ledger: ResetCreditReminderLedger;
  nowMs: number;
}): PlannedResetCreditReminder[] {
  const metaById = new Map(params.providerMeta.map((m) => [m.id, m]));
  const reportCounts = new Map<string, number>();
  for (const r of params.reports) {
    reportCounts.set(r.sourceId, (reportCounts.get(r.sourceId) ?? 0) + 1);
  }

  // Dedupe across aliased slots sharing the same underlying accountKey.
  const grouped = new Map<
    string,
    {
      accountKey: string;
      expiresAtIso: string;
      expiresAtMs: number;
      providerId: string;
      slotLabel: string;
      creditCount: number;
      totalAvailableCount: number;
    }
  >();

  for (const report of params.reports) {
    if ((reportCounts.get(report.sourceId) ?? 0) > 1) continue;
    if (report.status !== "available" || report.billingHint === "metered") continue;
    if (!isCodexFamily(report.sourceId, params.providerMeta)) continue;
    const summary = report.resetCredits;
    if (!summary || summary.availableCount <= 0 || !Array.isArray(summary.credits)) continue;

    const accountKey = params.getAccountKey(report.sourceId);
    if (!accountKey) continue;

    const slotLabel =
      metaById.get(report.sourceId)?.label?.trim() ||
      (report.sourceId === "codex" ? "Codex" : report.sourceId);

    const perExpiryCount = new Map<string, number>();
    for (const item of summary.credits) {
      if (!item.expiresAt) continue;
      const expMs = Date.parse(item.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= params.nowMs) continue;
      const normalizedIso = new Date(expMs).toISOString();
      perExpiryCount.set(normalizedIso, (perExpiryCount.get(normalizedIso) ?? 0) + 1);
    }

    for (const [expiresAtIso, count] of perExpiryCount.entries()) {
      const groupKey = `${accountKey}|${expiresAtIso}`;
      const existing = grouped.get(groupKey);
      if (!existing || count > existing.creditCount) {
        grouped.set(groupKey, {
          accountKey,
          expiresAtIso,
          expiresAtMs: Date.parse(expiresAtIso),
          providerId: report.sourceId,
          slotLabel,
          creditCount: count,
          totalAvailableCount: summary.availableCount,
        });
      }
    }
  }

  const plans: PlannedResetCreditReminder[] = [];
  for (const item of grouped.values()) {
    const remainingMs = item.expiresAtMs - params.nowMs;
    if (remainingMs <= 0 || remainingMs > STAGE_72H_MS) continue;

    const stage: ResetCreditReminderStage = remainingMs <= STAGE_24H_MS ? "24h" : "72h";
    const ledgerKey = hashResetCreditLedgerKey(item.accountKey, item.expiresAtIso, stage);
    if (Object.hasOwn(params.ledger.entries, ledgerKey)) continue;

    const supersededKeys: string[] = [];
    if (stage === "24h") {
      const key72h = hashResetCreditLedgerKey(item.accountKey, item.expiresAtIso, "72h");
      if (!Object.hasOwn(params.ledger.entries, key72h)) {
        supersededKeys.push(key72h);
      }
    }

    plans.push({
      ledgerKey,
      supersededKeys,
      messageId: `smart-router:codex-reset-credit:${ledgerKey}`,
      providerId: item.providerId,
      slotLabel: item.slotLabel,
      accountKey: item.accountKey,
      stage,
      expiresAtIso: item.expiresAtIso,
      remainingHours: remainingMs / 3_600_000,
      creditCount: item.creditCount,
      totalAvailableCount: item.totalAvailableCount,
    });
  }

  return plans.sort((a, b) => a.remainingHours - b.remainingHours);
}

const LEDGER_WRITE_CHAINS = new Map<string, Promise<void>>();
const LEDGER_LATEST_OWNER = new Map<string, symbol>();

async function writePrivateJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp.${process.pid}.${randomBytes(4).toString("hex")}.json`);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(tmp, "wx", 0o600);
    await fh.writeFile(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    await fh.chmod(0o600);
    await fh.close();
    fh = null;
    await rename(tmp, filePath);
  } catch (error) {
    if (fh) await fh.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

function enqueueWrite(key: string, work: () => Promise<void>): Promise<void> {
  const prev = LEDGER_WRITE_CHAINS.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(work);
  LEDGER_WRITE_CHAINS.set(key, next);
  return next.finally(() => {
    if (LEDGER_WRITE_CHAINS.get(key) === next) LEDGER_WRITE_CHAINS.delete(key);
  });
}

export interface CodexResetCreditReminderDeps {
  getConfig: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  getAccountKey: (providerId: string) => string | null;
  getProviderMeta: () => readonly ProviderRuntimeMeta[];
  ledgerPath?: string;
  now?: () => number;
}

export class CodexResetCreditReminderCoordinator {
  private readonly ledgerPath: string;
  private readonly resolvedLedgerPath: string;
  private readonly instanceOwner = Symbol("codex-reset-credit-reminders");
  private readonly now: () => number;
  private loaded = false;
  private inFlight = false;
  private disposed = false;
  private ledger: ResetCreditReminderLedger = { version: 1, entries: {} };

  constructor(private readonly deps: CodexResetCreditReminderDeps) {
    this.now = deps.now ?? Date.now;
    this.ledgerPath = deps.ledgerPath ?? join(resolvePluginDataDir(), CODEX_RESET_CREDIT_REMINDER_FILENAME);
    this.resolvedLedgerPath = resolve(this.ledgerPath);
    LEDGER_LATEST_OWNER.set(this.resolvedLedgerPath, this.instanceOwner);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const readRes = await readRegularNonSymlinkFileDetailed(this.ledgerPath);
    if (readRes.kind !== "ok") return;
    try {
      const parsed = reminderLedgerSchema.safeParse(JSON.parse(readRes.content));
      if (parsed.success) {
        this.ledger = parsed.data;
      }
    } catch {
    }
  }

  private async persistLedger(): Promise<boolean> {
    const owner = this.instanceOwner;
    const key = this.resolvedLedgerPath;
    const payload: ResetCreditReminderLedger = {
      ...this.ledger,
      updatedAt: new Date(this.now()).toISOString(),
    };
    let committed = false;
    await enqueueWrite(key, async () => {
      if (this.disposed || LEDGER_LATEST_OWNER.get(key) !== owner) return;
      await writePrivateJsonAtomic(this.ledgerPath, payload);
      committed = true;
    });
    return committed;
  }

  private async resolveLocalTargetBot(paseo: Paseo): Promise<ListedAgent | null> {
    const targets = this.deps.getConfig().recovery.quotaRebound.managerTargets;
    if (targets.length === 0) return null;

    const selfServerId =
      (await paseo.hosts
        ?.list?.()
        .then((res) => res.self?.serverId ?? null)
        .catch(() => null)) ?? null;

    for (const target of targets) {
      if (target.requireLocalHost && target.serverId && selfServerId && target.serverId !== selfServerId) {
        continue;
      }
      if (target.agentId) {
        const refreshed = await paseo.agents.ref(target.agentId).refresh().catch(() => null);
        const agent = refreshed?.agent as ListedAgent | undefined;
        if (agent && isLiveBotChat(agent) && !isHiddenHelperAgent(agent) && residentBot(agent)) {
          return agent;
        }
        continue;
      }
      const needle = target.botMatch.trim().toLowerCase();
      if (!needle) continue;
      let cursor: string | undefined;
      const matches: Array<{ agent: ListedAgent; groupKey: string }> = [];
      for (let pageIdx = 0; pageIdx < MAX_AGENT_LIST_PAGES; pageIdx += 1) {
        const page = await paseo.agents
          .list({
            includeBackground: true,
            sort: [{ key: "created_at", direction: "desc" }],
            page: { limit: 200, ...(cursor ? { cursor } : {}) },
          })
          .catch(() => null);
        if (!page) break;
        for (const entry of page.entries) {
          const agent = entry.agent;
          if (!isLiveBotChat(agent) || isHiddenHelperAgent(agent)) continue;
          const bot = residentBot(agent);
          if (!bot) continue;
          const display = botDisplayName(bot, {
            agentTitle: agent.title,
            workspaceTitle: entry.project?.workspaceName,
          });
          if (
            display.toLowerCase().includes(needle) ||
            (agent.title ?? "").toLowerCase().includes(needle)
          ) {
            const groupKey =
              bot.source === "personal-assistants" ? `pa:${agent.id}` : botGroupKey(bot);
            matches.push({ agent, groupKey });
          }
        }
        if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
        cursor = page.pageInfo.nextCursor;
      }
      if (matches.length > 0 && new Set(matches.map((m) => m.groupKey)).size === 1) {
        return matches[0]!.agent;
      }
    }
    return null;
  }

  async observeReports(
    reports: readonly NormalizedUsageReport[],
    paseo: Paseo | null,
    nowMs = this.now(),
  ): Promise<{ sent: number }> {
    if (this.disposed || this.inFlight || !paseo) return { sent: 0 };
    if (this.deps.isSettingsUsable && !this.deps.isSettingsUsable()) return { sent: 0 };

    this.inFlight = true;
    try {
      await this.ensureLoaded();
      const plans = planResetCreditReminders({
        reports,
        providerMeta: this.deps.getProviderMeta(),
        getAccountKey: this.deps.getAccountKey,
        ledger: this.ledger,
        nowMs,
      });
      if (plans.length === 0) return { sent: 0 };

      const bot = await this.resolveLocalTargetBot(paseo);
      if (!bot) return { sent: 0 };

      // Prune entries whose expiry passed more than 7 days ago.
      for (const [k, entry] of Object.entries(this.ledger.entries)) {
        const expMs = Date.parse(entry.expiresAtIso);
        if (Number.isFinite(expMs) && nowMs - expMs > PRUNE_EXPIRED_AFTER_MS) {
          delete this.ledger.entries[k];
        }
      }

      let sentCount = 0;
      for (const plan of plans) {
        if (this.disposed) break;
        for (const supKey of plan.supersededKeys) {
          this.ledger.entries[supKey] = {
            status: "superseded",
            messageId: `smart-router:codex-reset-credit:${supKey}`,
            expiresAtIso: plan.expiresAtIso,
            stage: "72h",
            count: plan.creditCount,
            claimedAtMs: nowMs,
          };
        }
        this.ledger.entries[plan.ledgerKey] = {
          status: "claimed",
          messageId: plan.messageId,
          expiresAtIso: plan.expiresAtIso,
          stage: plan.stage,
          count: plan.creditCount,
          claimedAtMs: nowMs,
        };
        const persisted = await this.persistLedger().catch(() => false);
        if (!persisted || this.disposed) break;

        const stageLabel = plan.stage === "24h" ? "24 小时内到期（最后提醒）" : "72 小时内到期";
        const prompt = [
          `[Codex 免费重置券临期提醒 · ${stageLabel}] 检测到本机 Codex 账号槽位「${plan.slotLabel}」有 ${plan.creditCount} 张免费限额重置券即将到期（当前该账号共有 ${plan.totalAvailableCount} 张可用重置券）。`,
          "",
          `- 到期时间：${plan.expiresAtIso}（剩余约 ${Math.max(1, Math.round(plan.remainingHours))} 小时）`,
          "- 说明：Smart Router 绝不会自动兑券；请在评估近期重任务需求后，由用户决定是否在额度吃紧时手动兑换使用。",
        ].join("\n");

        try {
          await paseo.agents.ref(bot.id).send(prompt, {
            activeTurnBehavior: "queue",
            messageId: plan.messageId,
          });
          this.ledger.entries[plan.ledgerKey] = {
            ...this.ledger.entries[plan.ledgerKey]!,
            status: "confirmed",
            confirmedAtMs: this.now(),
          };
          await this.persistLedger().catch(() => {});
          sentCount += 1;
        } catch {
          this.ledger.entries[plan.ledgerKey] = {
            ...this.ledger.entries[plan.ledgerKey]!,
            status: "uncertain",
          };
          await this.persistLedger().catch(() => {});
        }
      }

      return { sent: sentCount };
    } finally {
      this.inFlight = false;
    }
  }

  dispose(): void {
    this.disposed = true;
  }
}
