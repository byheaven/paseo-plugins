import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
} from "../shared/ask-card";
import type { NormalizedUsageReport } from "../shared/auto-resume";
import { isCompactionTurn } from "../shared/compaction";
import {
  checkErrorRetryEligibility,
  detectUnsettledHighRiskTool,
  type TimelineToolRowLike,
} from "../shared/error-retry";
import {
  PI_FALLBACK_COOLDOWN_MS,
  PI_FALLBACK_MESSAGE_PREFIX,
  PI_FALLBACK_METADATA_KEY,
  buildPiFallbackPrompt,
  detectPiGoogleUltraFallback,
  isPiGoogleUltraSession,
  mapPiGoogleUltraToAntigravity,
  parsePiFallbackRecord,
  selectAntigravityFallbackTarget,
  type PiFallbackRecord,
} from "../shared/pi-fallback";
import { extractBotId } from "../shared/project-classifier";
import { switchAgentProviderInPlace, type ProviderSwitchParams } from "./provider-switch";
import {
  agentModel,
  isEnded,
  isSameWorkspaceChild,
  timeMs,
  type ResumeAgent,
} from "./resume-lifecycle";
import { probeLiveUsage } from "./usage-probe";

type Paseo = PluginHandlerContext["paseo"];

function resolvePaseoHome(): string {
  return process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
}

async function readLocalDisabledProviders(): Promise<Set<string>> {
  const disabled = new Set<string>();
  try {
    const raw = await readFile(join(resolvePaseoHome(), "config.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      agents?: { providers?: Record<string, { enabled?: unknown }> };
    };
    const providers = parsed.agents?.providers;
    if (providers && typeof providers === "object") {
      for (const [name, entry] of Object.entries(providers)) {
        if (entry && typeof entry === "object" && entry.enabled === false) {
          disabled.add(name);
        }
      }
    }
  } catch {
  }
  return disabled;
}

function extractTurnErrorTexts(entries: readonly unknown[], turnId: string | null): {
  errorMessages: string[];
  closingAssistantText: string;
} {
  const errorMessages: string[] = [];
  let closingAssistantText = "";

  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { turnId?: string | null; item?: Record<string, unknown> };
    if (turnId && row.turnId && row.turnId !== turnId) continue;
    const item = row.item;
    if (!item || typeof item !== "object") continue;
    if (item.type === "error" && typeof item.message === "string" && item.message.trim()) {
      errorMessages.push(item.message.trim());
    } else if (
      item.type === "notification" &&
      item.level !== "info" &&
      typeof item.message === "string" &&
      item.message.trim()
    ) {
      errorMessages.push(item.message.trim());
    } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      closingAssistantText = item.text.trim();
    }
  }

  return { errorMessages, closingAssistantText };
}

async function isEligibleForPiFallback(paseo: Paseo, agent: ResumeAgent): Promise<boolean> {
  if (isEnded(agent)) return false;
  const isBot = extractBotId({ metadata: agent.metadata, cwd: agent.cwd }) !== null;
  let workspaceBackground = false;
  if (!isBot && agent.workspaceId) {
    const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh().catch(() => null);
    if (!workspace) return false;
    workspaceBackground = workspace.background === true;
  }
  const sameWorkspaceChild = await isSameWorkspaceChild(paseo, agent);
  return checkErrorRetryEligibility({
    agent: {
      ...agent,
      parentAgentId: sameWorkspaceChild ? (agent.labels?.["paseo.parent-agent-id"] ?? "child") : null,
    },
    workspaceBackground,
  }).eligible;
}

export interface PiFallbackCoordinatorDeps {
  now?: () => number;
  probeUsage?: (paseo: Paseo, options?: { forceRefresh?: boolean }) => Promise<NormalizedUsageReport[]>;
  readDisabledProviders?: () => Promise<ReadonlySet<string>>;
  switchProvider?: (params: ProviderSwitchParams) => Promise<void>;
  onFallbackApplied?: (agentId: string, record: PiFallbackRecord, paseo: Paseo) => void;
}

export class PiFallbackCoordinator {
  private readonly agentLocks = new Map<string, Promise<void>>();

  constructor(private readonly deps?: PiFallbackCoordinatorDeps) {}

  private nowMs(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  private serialize<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.agentLocks.get(agentId) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.agentLocks.set(agentId, tail);
    void tail.then(() => {
      if (this.agentLocks.get(agentId) === tail) this.agentLocks.delete(agentId);
    });
    return result;
  }

  async onTurnAfter(
    event: { agent: PluginHookAgent; outcome: PluginTurnOutcome; turnId: string | null },
    paseo: Paseo,
  ): Promise<{ handled: boolean }> {
    return this.serialize(event.agent.id, async () => {
      const handle = paseo.agents.ref(event.agent.id);
      const snapshot = (await handle.refresh())?.agent;
      if (!snapshot) return { handled: false };

      const currentModel = agentModel(snapshot);
      if (!isPiGoogleUltraSession(snapshot.provider, currentModel) || !currentModel) {
        return { handled: false };
      }

      const page = await handle.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const lastUserIndex = entries.findLastIndex((row) => row.item.type === "user_message");
      const effectiveTurnId = event.turnId ?? entries[lastUserIndex]?.turnId ?? null;

      const compactionTurn = isCompactionTurn(entries, effectiveTurnId);
      const { errorMessages, closingAssistantText } = extractTurnErrorTexts(entries, effectiveTurnId);
      const nowMs = this.nowMs();

      const detected = detectPiGoogleUltraFallback({
        outcome: event.outcome,
        errorMessages,
        closingAssistantText,
        isCompactionTurn: compactionTurn,
        nowMs,
      });
      if (!detected) return { handled: false };

      if (
        snapshot.provider !== event.agent.provider ||
        (snapshot.activeTurn && snapshot.activeTurn.turnId !== effectiveTurnId) ||
        !(await isEligibleForPiFallback(paseo, snapshot))
      ) {
        return { handled: false };
      }

      const prior = parsePiFallbackRecord(snapshot.metadata?.[PI_FALLBACK_METADATA_KEY]);
      if (prior) {
        if (effectiveTurnId && prior.turnId === effectiveTurnId) {
          return { handled: true };
        }
        if (nowMs - timeMs(prior.at) < PI_FALLBACK_COOLDOWN_MS) {
          return { handled: false };
        }
      }

      const sideEffect = detectUnsettledHighRiskTool(
        entries as unknown as readonly TimelineToolRowLike[],
        effectiveTurnId,
      );
      if (sideEffect.blocked) {
        return { handled: false };
      }

      const mapped = mapPiGoogleUltraToAntigravity(
        currentModel,
        (snapshot as { thinkingOptionId?: string | null }).thinkingOptionId ?? null,
      );
      const [reports, disabledProviders] = await Promise.all([
        (this.deps?.probeUsage ?? probeLiveUsage)(paseo, { forceRefresh: false }).catch(() => []),
        (this.deps?.readDisabledProviders ?? readLocalDisabledProviders)().catch(
          () => new Set<string>(),
        ),
      ]);

      const target = selectAntigravityFallbackTarget({
        model: mapped.model,
        reports,
        disabledProviders,
        nowMs,
      });
      if (!target) return { handled: false };

      const nowIso = new Date(nowMs).toISOString();
      const messageId = `${PI_FALLBACK_MESSAGE_PREFIX}${nowMs.toString(36)}-${randomBytes(3).toString("hex")}`;
      const prompt = buildPiFallbackPrompt({
        reason: detected.reason,
        targetProvider: target.provider,
        targetModel: mapped.model,
      });

      const record: PiFallbackRecord = {
        at: nowIso,
        turnId: effectiveTurnId,
        reason: detected.reason,
        fromModel: currentModel,
        toProvider: target.provider,
        toModel: mapped.model,
      };

      try {
        await (this.deps?.switchProvider ?? switchAgentProviderInPlace)({
          agentId: snapshot.id,
          provider: target.provider,
          model: mapped.model,
          modeId: target.modeId,
          thinkingOptionId: mapped.thinkingOptionId,
          text: prompt,
          messageId,
        });
      } catch (error) {
        console.warn("[ask-inbox:pi-fallback] provider switch failed", snapshot.id, error);
        return { handled: false };
      }

      await handle
        .setMetadata({
          [PI_FALLBACK_METADATA_KEY]: record,
          [LAST_ERROR_METADATA_KEY]: null,
          [ERROR_ACK_AT_METADATA_KEY]: nowIso,
        })
        .catch(() => {});

      this.deps?.onFallbackApplied?.(snapshot.id, record, paseo);
      return { handled: true };
    });
  }
}
