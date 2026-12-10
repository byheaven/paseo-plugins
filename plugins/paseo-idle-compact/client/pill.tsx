import { useEffect, useMemo, useState, useSyncExternalStore, type ComponentType } from "react";
import { View } from "react-native";
import {
  useAgent,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginIconProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import type { StatusSnapshot } from "../shared/config";
import { buildPillPresentation, type PillTone } from "./format";

export interface SnapshotStore {
  getSnapshot(): StatusSnapshot | null;
  subscribe(listener: () => void): () => void;
}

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

function createToneIconComponent(
  tone: PillTone,
  colors: PluginComposerPillItemProps["theme"]["colors"],
): ComponentType<PluginIconProps> {
  return function CacheToneIcon({ size }: PluginIconProps) {
    const boxSize = Math.max(12, Math.round(size));
    if (tone === "running") {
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
              width: 10,
              height: 10,
              borderRadius: 5,
              borderWidth: 1.5,
              borderColor: colors.accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View
              style={{
                width: 4,
                height: 4,
                borderRadius: 2,
                backgroundColor: colors.accent,
              }}
            />
          </View>
        </View>
      );
    }

    if (tone === "scheduled") {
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
              width: 10,
              height: 10,
              borderRadius: 5,
              borderWidth: 1.5,
              borderColor: colors.statusWarning,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View
              style={{
                width: 4,
                height: 4,
                borderRadius: 2,
                backgroundColor: colors.statusWarning,
              }}
            />
          </View>
        </View>
      );
    }

    if (tone === "cold") {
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
              borderWidth: 1.5,
              borderColor: colors.foregroundMuted,
            }}
          />
        </View>
      );
    }

    const dotColor =
      tone === "hot"
        ? colors.statusSuccess
        : tone === "warm"
          ? colors.statusWarning
          : tone === "danger"
            ? colors.statusDanger
            : colors.accent;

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
            backgroundColor: dotColor,
          }}
        />
      </View>
    );
  };
}

export function createCacheStatusPill(
  store: SnapshotStore,
  PopoverContent: ComponentType<PluginComposerPillPopoverProps>,
) {
  return function CacheStatusPill({ agentId, theme, openPopover }: PluginComposerPillItemProps) {
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const liveStatus = useAgent(agentId, (agent) => agent.status);
    const nowMs = useClockTick30s();

    const entry = useMemo(
      () => snapshot?.tracked.find((item) => item.agentId === agentId) ?? null,
      [snapshot, agentId],
    );

    const liveIsRunning = liveStatus !== null ? liveStatus === "running" : undefined;
    const presentation = useMemo(() => {
      if (!entry || !snapshot) return null;
      return buildPillPresentation(entry, snapshot.config, nowMs, liveIsRunning);
    }, [entry, snapshot, nowMs, liveIsRunning]);

    const tone = presentation?.tone ?? "cold";
    const icon = useMemo(
      () => createToneIconComponent(tone, theme.colors),
      [tone, theme.colors],
    );

    if (!presentation) return null;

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
