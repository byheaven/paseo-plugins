import { useComposer, useRpc, type PluginComposerItemProps, type PluginIcon } from "@getpaseo/plugin/client";
import { Icon, Select } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  parseDraftRouteOverride,
} from "../shared/route-metadata";
import { routerPreviewRpc, type RouterPreviewOutput } from "../shared/rpc";
import { SMART_ROUTER_PROVIDER_ID } from "../shared/settings";
import {
  resolveDraftRouteControl,
  shouldDropDraftOverride,
  type DraftRouteIntent,
} from "./draft-route-control";
import { useNow } from "./recovery-store";
import {
  AccountStateSyncBridge,
  acceptHostSnapshot,
  fetchAcceptedHostSnapshot,
  getHostEpochSeq,
  livePreviewQueryKey,
} from "./state-sync";
import { toneColor } from "./theme";

const POLL_MS = 60_000;
const STALE_MS = 45_000;

function useLivePreview(hostId: string, enabled: boolean) {
  const preview = useRpc(routerPreviewRpc);
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => livePreviewQueryKey(hostId), [hostId]);
  const refreshSeqRef = useRef(0);
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;

  const query = useQuery({
    queryKey,
    queryFn: async () =>
      fetchAcceptedHostSnapshot({
        queryClient,
        hostId,
        queryKey,
        fetchSnapshot: () => preview({}),
      }),
    enabled,
    staleTime: STALE_MS,
  });

  useEffect(() => {
    refreshSeqRef.current += 1;
  }, [hostId]);

  // Every mounted copy ticks, but only a tick that finds the shared entry stale fetches, so the
  // copies never poll the daemon twice for the same minute (a per-observer refetchInterval would).
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => {
      void queryClient.refetchQueries({ queryKey, stale: true }, { cancelRefetch: false });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, queryClient, queryKey]);

  const refresh = useCallback(async () => {
    const targetHostId = hostIdRef.current;
    const targetKey = livePreviewQueryKey(targetHostId);
    const invokePreview = preview;
    const startSeq = getHostEpochSeq(queryClient, targetHostId);
    const seq = ++refreshSeqRef.current;
    await queryClient.cancelQueries({ queryKey: targetKey });
    if (seq !== refreshSeqRef.current || hostIdRef.current !== targetHostId) return;
    const fresh = await invokePreview({ refreshUsage: true });
    if (seq !== refreshSeqRef.current || hostIdRef.current !== targetHostId) return;
    queryClient.setQueryData<RouterPreviewOutput>(targetKey, (prev) =>
      acceptHostSnapshot(queryClient, targetHostId, prev, fresh, {
        activeRefresh: true,
        startedAtTargetSeq: startSeq,
      }),
    );
  }, [preview, queryClient]);
  return { query, refresh };
}

/**
 * The draft composer's route control: which model Smart Router will pick right now and why, live
 * quota for every candidate, and a pin that applies to this one new session only. It stays out
 * of running agents and of drafts on any other provider.
 */
export function createDraftRouteItem({ openSettings }: { openSettings(): void }) {
  return function DraftRouteItem({ theme, host }: PluginComposerItemProps) {
    const composer = useComposer();
    const composerRef = useRef(composer);
    composerRef.current = composer;

    const hostId = host?.id || "local";
    const { context, agent } = composer;
    const active = context !== "agent" && agent.provider === SMART_ROUTER_PROVIDER_ID;
    const rawOverride = agent.metadata[SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY];
    const override = useMemo(() => parseDraftRouteOverride(rawOverride), [rawOverride]);

    const { query, refresh } = useLivePreview(hostId, active);
    const nowMs = useNow(active ? 60_000 : 0);

    const dropOverride = shouldDropDraftOverride({ context, provider: agent.provider, override });
    useEffect(() => {
      if (!dropOverride) return;
      composerRef.current
        .setMetadata({ [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: null })
        .catch(() => {});
    }, [dropOverride]);

    const view = useMemo(
      () =>
        resolveDraftRouteControl({
          status: query.data ? "ready" : query.isError ? "error" : "loading",
          preview: query.data,
          modelId: agent.model,
          override,
          nowMs,
        }),
      [query.data, query.isError, agent.model, override, nowMs],
    );

    const options = useMemo(
      () => view.choices.map(({ value, label, description }) => ({ value, label, description })),
      [view.choices],
    );

    // Highlight active one-shot override and degraded/warning states with theme-aware semantic color
    // across desktop toolbar, narrow overflow sheet, and mobile drawer.
    const iconColor =
      view.tone === "muted" ? null : toneColor(theme.colors, view.tone);
    const selectIcon = useMemo<PluginIcon>(() => {
      if (!iconColor) return view.icon;
      const iconName = view.icon;
      const color = iconColor;
      return function TintedDraftRouteIcon({ size }) {
        return <Icon name={iconName} size={size} color={color} />;
      };
    }, [view.icon, iconColor]);

    const run = (intent: DraftRouteIntent | undefined): Promise<void> | void => {
      switch (intent?.kind) {
        case "auto":
          if (!override) return;
          return composer.setMetadata({ [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: null });
        case "pin":
          return composer.setMetadata({ [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: intent.pin });
        case "refresh":
          return refresh();
        case "settings":
          openSettings();
          return;
        default:
          return;
      }
    };

    if (!active) return null;

    return (
      <>
        <AccountStateSyncBridge hostId={hostId} />
        <Select
          title="本次模型"
          icon={selectIcon}
          value={view.value}
          options={options}
          onValueChange={({ value }) => run(view.choices.find((choice) => choice.value === value)?.intent)}
        />
      </>
    );
  };
}
