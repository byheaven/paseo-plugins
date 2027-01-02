import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  useAgents,
  useComposer,
  type PluginComposer,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import { ASK_INBOX_BOT_DRAFT_META_KEY, type BotAgentConfig } from "../shared/bots";
import { useCrossHostBots } from "./bot-data";
import { DraftEngineGuard, sameEngine, type DraftEngine } from "./draft-engine-guard";
import { readWebWorkspaceLocation, webDraftEngineStorage } from "./web";

const OWN_ENGINE_WAIT_MS = 1_000;
const PROVIDER_WAIT_MS = 10_000;
const POLL_MS = 50;

const engineGuard = new DraftEngineGuard(webDraftEngineStorage);

export function engineOf(agent: PluginComposer["agent"]): DraftEngine | null {
  const { provider, model, mode, thinking } = agent;
  return provider ? { provider, model, mode, thinking } : null;
}

/** Null when the Bot leaves the engine to the host, or names a host profile. */
export function configuredEngine(config: BotAgentConfig | null): DraftEngine | null {
  if (!config?.provider) return null;
  const slash = config.provider.indexOf("/");
  return {
    provider: slash > 0 ? config.provider.slice(0, slash) : config.provider,
    model: (slash > 0 ? config.provider.slice(slash + 1) : config.model) || null,
    mode: config.modeId ?? null,
    thinking: config.thinkingOptionId ?? null,
  };
}

function markedEngine(marker: JsonValue | undefined, botId: string): DraftEngine | null {
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return null;
  const { botId: marked, engine } = marker as {
    botId?: string;
    engine?: DraftEngine | null;
  };
  return marked === botId ? (engine ?? null) : null;
}

const pause = () => new Promise((resolve) => setTimeout(resolve, POLL_MS));

/** A new draft shows no engine until Paseo has loaded the user's default. Someone may have none. */
async function ownEngine(composer: () => PluginComposer | null): Promise<DraftEngine | null> {
  const deadline = Date.now() + OWN_ENGINE_WAIT_MS;
  for (;;) {
    const target = composer();
    const engine = target && engineOf(target.agent);
    if (!target || engine || Date.now() >= deadline) return engine;
    await pause();
  }
}

/** Resolves false when the host never offered the provider, or the draft closed first. */
async function applyEngine(
  composer: () => PluginComposer | null,
  engine: DraftEngine,
): Promise<boolean> {
  const deadline = Date.now() + PROVIDER_WAIT_MS;
  for (;;) {
    const target = composer();
    if (!target || Date.now() >= deadline) return false;
    try {
      // It rejects until the host's provider list has arrived.
      await target.setProvider(engine.provider);
      break;
    } catch {
      await pause();
    }
  }
  if (engine.model) await composer()?.setModel(engine.model);
  if (engine.mode) await composer()?.setMode(engine.mode);
  if (engine.thinking) await composer()?.setThinking(engine.thinking);
  return true;
}

/** Null once the composer has gone. */
function useLatestComposer(composer: PluginComposer): () => PluginComposer | null {
  const latest = useRef<PluginComposer | null>(composer);
  latest.current = composer;
  useEffect(
    () => () => {
      latest.current = null;
    },
    [],
  );
  return useMemo(() => () => latest.current, []);
}

/** Draws nothing. Makes a new tab in a Bot's workspace start as that Bot. */
export function BotDraftItem({ host }: PluginComposerItemProps) {
  const { context } = useComposer();
  return context === "agent" ? null : <DraftItem hostId={host.id} context={context} />;
}

function DraftItem({
  hostId,
  context,
}: {
  readonly hostId: string;
  readonly context: PluginComposer["context"];
}) {
  // A composer does not say which workspace it is in. It is mounted when its workspace is shown.
  const [workspaceId] = useState(() => {
    const shown = context === "draft" ? readWebWorkspaceLocation() : null;
    return shown?.serverId === hostId ? shown.workspaceId : null;
  });
  const { bots, isLoading } = useCrossHostBots();
  const local = bots.filter((entry) => entry.serverId === hostId);
  const mainIds = local.map((entry) => entry.bot.mainAgentId).join();
  const mainsQuery = useMemo(
    () => ({
      where: (agent: PluginAgentSnapshot) =>
        workspaceId !== null &&
        agent.hostId === hostId &&
        agent.workspaceId === workspaceId &&
        mainIds.split(",").includes(agent.id),
    }),
    [hostId, workspaceId, mainIds],
  );
  const mainsHere = useAgents(mainsQuery);
  if (isLoading) return null;
  const entry =
    workspaceId === null
      ? undefined
      : (local.find(({ bot }) => bot.workspaceId === workspaceId) ??
        local.find(({ bot }) => mainsHere.some((main) => main.id === bot.mainAgentId)));
  if (entry) return <BotDraft key={entry.key} entry={entry} />;
  return context === "draft" && workspaceId === null ? null : <OrdinaryDraft />;
}

function BotDraft({ entry }: { readonly entry: ResolvedCrossHostBot }) {
  const { bot } = entry;
  const composer = useComposer();
  const latest = useLatestComposer(composer);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const marker = composer.agent.metadata[ASK_INBOX_BOT_DRAFT_META_KEY];
    const engine = markedEngine(marker, bot.id) ?? configuredEngine(bot.agentConfig);
    void (async () => {
      await composer.setMetadata({
        [ASK_INBOX_BOT_DRAFT_META_KEY]: { botId: bot.id, engine: engine && { ...engine } },
      });
      if (engine) {
        engineGuard.borrow(await ownEngine(latest), engine);
        if (!(await applyEngine(latest, engine))) return;
        const options = bot.agentConfig?.options;
        if (options) await latest()?.setOptions(options);
      }
      setReady(true);
    })().catch(() => {});
    // Once per draft: afterwards the engine is the user's to change.
  }, []);

  useEffect(() => {
    const engine = engineOf(composer.agent);
    if (!ready || !engine) return;
    engineGuard.keep(engine);
    const marker = composer.agent.metadata[ASK_INBOX_BOT_DRAFT_META_KEY];
    // A sent draft has no metadata left to update.
    if (marker === undefined || sameEngine(markedEngine(marker, bot.id), engine)) return;
    void composer
      .setMetadata({ [ASK_INBOX_BOT_DRAFT_META_KEY]: { botId: bot.id, engine: { ...engine } } })
      .catch(() => {});
  });
  return null;
}

function OrdinaryDraft() {
  const composer = useComposer();
  const latest = useLatestComposer(composer);
  const initialProvider = useRef<string | null>(null);
  const seen = useRef(false);
  const engine = engineOf(composer.agent);
  const { provider, model } = composer.agent;
  useEffect(() => {
    if (!engine) return;
    if (initialProvider.current === null) {
      initialProvider.current = engine.provider;
    } else if (engine.provider !== initialProvider.current) {
      seen.current = true;
    }
    const own = engineGuard.repay(engine, !seen.current);
    if (own || engine.model !== null) {
      seen.current = true;
    }
    if (own) void applyEngine(latest, own).catch(() => {});
  }, [provider, model]);
  return null;
}
