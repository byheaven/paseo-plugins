import { useEffect, useMemo, useState, useSyncExternalStore, type ComponentType } from "react";
import { View } from "react-native";
import {
  useAgent,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginIconProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import {
  idleCompactSettings,
  type IdleCompactConfig,
} from "../shared/config";
import { resolvePillPresentation, type PillTone } from "./format";
import type { SnapshotStore } from "./snapshot-store";

export type { SnapshotStore } from "./snapshot-store";

const DEFAULT_PILL_CONFIG: IdleCompactConfig = idleCompactSettings.schema.parse({});
const TICK_INTERVAL_MS = 30_000;

function useClockTick30s(): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, TICK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);
  return nowMs;
}

export function createDangerDotIcon(
  color: string,
): ComponentType<PluginIconProps> {
  return function CompactionDangerDot({ size }: PluginIconProps) {
    const boxSize = Math.max(12, Math.round(size));
    return (
      <View
        style={{
          width: boxSize,
          height: boxSize,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: color,
          }}
        />
      </View>
    );
  };
}

export function resolveCachePillIcon(
  tone: PillTone,
  dangerIcon: ComponentType<PluginIconProps>,
): "Minimize2" | ComponentType<PluginIconProps> {
  // Dark Cockpit: keep routine cache telemetry monochrome; only compaction failure lights red.
  return tone === "danger" ? dangerIcon : "Minimize2";
}

export function createCacheStatusPill(
  store: SnapshotStore,
  PopoverContent: ComponentType<PluginComposerPillPopoverProps>,
) {
  return function CacheStatusPill({ agentId, theme, openPopover }: PluginComposerPillItemProps) {
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const liveAgent = useAgent(agentId);
    const nowMs = useClockTick30s();

    const entry = useMemo(
      () => snapshot?.tracked.find((item) => item.agentId === agentId) ?? null,
      [snapshot, agentId],
    );

    const supported = liveAgent !== null && !liveAgent.background && liveAgent.provider.trim().length > 0;
    useEffect(() => {
      if (supported) return store.requestSession(agentId);
    }, [supported, agentId]);

    const config = snapshot?.config ?? DEFAULT_PILL_CONFIG;
    const presentation = useMemo(
      () =>
        resolvePillPresentation({
          entry,
          liveAgent,
          config,
          nowMs,
        }),
      [entry, liveAgent, config, nowMs],
    );

    const dangerIcon = useMemo(
      () => createDangerDotIcon(theme.colors.statusDanger),
      [theme.colors.statusDanger],
    );

    if (!presentation) return null;

    const icon = resolveCachePillIcon(presentation.tone, dangerIcon);

    return (
      <ComposerPill
        icon={icon}
        label={presentation.label}
        title={presentation.tooltip}
        onPress={() => openPopover(PopoverContent)}
      />
    );
  };
}
