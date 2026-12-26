import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { routerPreviewRpc, type RouterPreviewOutput } from "../shared/rpc";
import type { SmartRouterConfig } from "../shared/settings";
import { stableKey } from "./config-edit";
import {
  acceptHostSnapshot,
  fetchAcceptedHostSnapshot,
  getHostEpochSeq,
  routerPreviewQueryKey,
} from "./state-sync";

export interface RouterPreviewState {
  data: RouterPreviewOutput | null;
  error: string | null;
  /** True until the first answer for the current config arrives. */
  pending: boolean;
  refreshing: boolean;
  /** Re-reads preview from the daemon; bypasses usage cache unless `forceUsage: false`. */
  refresh(options?: { forceUsage?: boolean }): Promise<void>;
}

const DEFAULT_HOST_ID = "local";
const PREVIEW_STALE_MS = 15_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Dry-runs `config` on the daemon backed by `@tanstack/react-query`: every route's live winner,
 * the host's engines, live quota, accounts, retained dirs, and recent decisions. Strictly scoped
 * per `hostId` so switching hosts never carries stale config or placeholder data across hosts.
 */
export function useRouterPreview(
  config: SmartRouterConfig | null,
  options: { hostId?: string; debounceMs?: number; pollMs?: number } = {},
): RouterPreviewState {
  const { hostId = DEFAULT_HOST_ID, debounceMs = 0, pollMs = 0 } = options;
  const preview = useRpc(routerPreviewRpc);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const queryClient = useQueryClient();

  const rawKey = useMemo(() => (config ? stableKey(config) : null), [config]);
  const latestConfigRef = useRef(config);
  latestConfigRef.current = config;

  const [debounced, setDebounced] = useState<{
    hostId: string;
    key: string | null;
    config: SmartRouterConfig | null;
  }>(() => ({ hostId, key: rawKey, config }));

  useEffect(() => {
    if (rawKey === null || latestConfigRef.current === null) {
      setDebounced({ hostId, key: null, config: null });
      return;
    }
    const nextConfig = latestConfigRef.current;
    // Immediately flush when hostId changes or debounceMs is 0 so host B never queries host A's config.
    if (debounceMs <= 0 || debounced.hostId !== hostId) {
      setDebounced({ hostId, key: rawKey, config: nextConfig });
      return;
    }
    const timer = setTimeout(() => {
      setDebounced({ hostId, key: rawKey, config: latestConfigRef.current });
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [hostId, rawKey, debounceMs, debounced.hostId]);

  const activeKey = debounced.hostId === hostId ? debounced.key : null;
  const activeConfig = debounced.hostId === hostId ? debounced.config : null;
  const queryKey = useMemo(
    () => routerPreviewQueryKey(hostId, activeKey ?? "__disabled__"),
    [hostId, activeKey],
  );

  const query = useQuery({
    queryKey,
    queryFn: async () => {
      if (!activeConfig) {
        throw new Error("Preview disabled");
      }
      return fetchAcceptedHostSnapshot({
        queryClient,
        hostId,
        queryKey,
        fetchSnapshot: () => preview({ draftConfig: activeConfig }),
      });
    },
    enabled: activeKey !== null && activeConfig !== null,
    // Keep previous data ONLY within the exact same hostId (H1).
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey?.[2] === hostId ? previousData : undefined,
    staleTime: PREVIEW_STALE_MS,
    refetchOnWindowFocus: false,
  });

  const [inFlightByHost, setInFlightByHost] = useState<Record<string, number>>({});
  const [manualErrorByHost, setManualErrorByHost] = useState<Record<string, string>>({});
  const manualInFlightByHost = useRef<Map<string, number>>(new Map());
  const manualSeq = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Invalidate any pending manual refresh sequence whenever hostId switches so round-tripping
  // Host A -> Host B -> Host A never resumes a pre-switch refresh.
  useEffect(() => {
    manualSeq.current += 1;
  }, [hostId]);

  // Clear stale manual refresh errors for this host when switching config or after a fresh query succeeds.
  useEffect(() => {
    setManualErrorByHost((prev) => {
      if (!(hostId in prev)) return prev;
      const { [hostId]: _removed, ...rest } = prev;
      return rest;
    });
  }, [hostId, activeKey, query.dataUpdatedAt]);

  useEffect(() => {
    if (activeKey === null || pollMs <= 0) return;
    const timer = setInterval(() => {
      if ((manualInFlightByHost.current.get(hostId) ?? 0) > 0) return;
      void queryClient.refetchQueries({ queryKey, stale: true }, { cancelRefetch: false });
    }, pollMs);
    return () => clearInterval(timer);
  }, [activeKey, hostId, pollMs, queryClient, queryKey]);

  const activeConfigRef = useRef(activeConfig);
  activeConfigRef.current = activeConfig;
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;

  const refresh = useCallback(
    async (opts?: { forceUsage?: boolean }) => {
      const draftConfig = activeConfigRef.current;
      if (!draftConfig) return;
      const targetKey = queryKeyRef.current;
      const targetHostId = hostIdRef.current;
      const invokePreview = previewRef.current;
      const startSeq = getHostEpochSeq(queryClient, targetHostId);
      const seq = ++manualSeq.current;
      manualInFlightByHost.current.set(
        targetHostId,
        (manualInFlightByHost.current.get(targetHostId) ?? 0) + 1,
      );
      setInFlightByHost((prev) => ({
        ...prev,
        [targetHostId]: (prev[targetHostId] ?? 0) + 1,
      }));
      setManualErrorByHost((prev) => {
        if (!(targetHostId in prev)) return prev;
        const { [targetHostId]: _removed, ...rest } = prev;
        return rest;
      });
      try {
        await queryClient.cancelQueries({ queryKey: targetKey });
        if (seq !== manualSeq.current || hostIdRef.current !== targetHostId) return;
        const fresh = await invokePreview({
          draftConfig,
          ...(opts?.forceUsage !== false ? { refreshUsage: true } : {}),
        });
        if (seq !== manualSeq.current || hostIdRef.current !== targetHostId) return;
        queryClient.setQueryData<RouterPreviewOutput>(targetKey, (prev) =>
          acceptHostSnapshot(queryClient, targetHostId, prev, fresh, {
            activeRefresh: true,
            startedAtTargetSeq: startSeq,
          }),
        );
      } catch (cause) {
        if (mounted.current && seq === manualSeq.current && hostIdRef.current === targetHostId) {
          const msg = messageOf(cause);
          setManualErrorByHost((prev) => ({ ...prev, [targetHostId]: msg }));
        }
      } finally {
        const cur = manualInFlightByHost.current.get(targetHostId) ?? 0;
        if (cur <= 1) manualInFlightByHost.current.delete(targetHostId);
        else manualInFlightByHost.current.set(targetHostId, cur - 1);
        if (mounted.current) {
          setInFlightByHost((prev) => {
            const count = prev[targetHostId] ?? 0;
            if (count <= 1) {
              if (!(targetHostId in prev)) return prev;
              const { [targetHostId]: _removed, ...rest } = prev;
              return rest;
            }
            return { ...prev, [targetHostId]: count - 1 };
          });
        }
      }
    },
    [queryClient],
  );

  const refreshing = (inFlightByHost[hostId] ?? 0) > 0;
  const manualError = manualErrorByHost[hostId] ?? null;
  const error = manualError ?? (query.isError ? messageOf(query.error) : null);
  const pending =
    rawKey !== null &&
    (rawKey !== activeKey || query.isPlaceholderData || (query.isPending && !query.data));

  return {
    data: query.data ?? null,
    error,
    pending,
    refreshing,
    refresh,
  };
}
