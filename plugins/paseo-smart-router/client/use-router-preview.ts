import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { routerPreviewRpc, type RouterPreviewOutput } from "../shared/rpc";
import type { SmartRouterConfig } from "../shared/settings";
import { stableKey } from "./config-edit";
import { routerPreviewQueryKey, shouldAcceptFreshSnapshot } from "./state-sync";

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
 * the host's engines, live quota, accounts, retained dirs, and recent decisions. Passing null
 * pauses it. Participates in `smart-router.state.events` atomic epoch invalidation.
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
  const [debounced, setDebounced] = useState<{ key: string | null; config: SmartRouterConfig | null }>(
    () => ({ key: rawKey, config }),
  );

  useEffect(() => {
    if (rawKey === null || config === null) {
      setDebounced({ key: null, config: null });
      return;
    }
    if (debounceMs <= 0) {
      setDebounced({ key: rawKey, config });
      return;
    }
    const timer = setTimeout(() => {
      setDebounced({ key: rawKey, config });
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [rawKey, config, debounceMs]);

  const activeKey = debounced.key;
  const activeConfig = debounced.config;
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
      return previewRef.current({ draftConfig: activeConfig });
    },
    enabled: activeKey !== null && activeConfig !== null,
    placeholderData: keepPreviousData,
    staleTime: PREVIEW_STALE_MS,
    refetchOnWindowFocus: false,
  });

  const [refreshing, setRefreshing] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);
  const manualInFlight = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeKey === null || pollMs <= 0) return;
    const timer = setInterval(() => {
      if (manualInFlight.current > 0) return;
      void queryClient.refetchQueries({ queryKey, stale: true }, { cancelRefetch: false });
    }, pollMs);
    return () => clearInterval(timer);
  }, [activeKey, pollMs, queryClient, queryKey]);

  const activeConfigRef = useRef(activeConfig);
  activeConfigRef.current = activeConfig;
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;

  const refresh = useCallback(
    async (opts?: { forceUsage?: boolean }) => {
      const draftConfig = activeConfigRef.current;
      if (!draftConfig) return;
      const targetKey = queryKeyRef.current;
      manualInFlight.current += 1;
      setRefreshing(true);
      setManualError(null);
      try {
        await queryClient.cancelQueries({ queryKey: targetKey });
        const fresh = await previewRef.current({
          draftConfig,
          ...(opts?.forceUsage !== false ? { refreshUsage: true } : {}),
        });
        queryClient.setQueryData<RouterPreviewOutput>(targetKey, (prev) =>
          shouldAcceptFreshSnapshot(prev, fresh) ? fresh : prev!,
        );
      } catch (cause) {
        if (mounted.current) setManualError(messageOf(cause));
      } finally {
        manualInFlight.current = Math.max(0, manualInFlight.current - 1);
        if (mounted.current && manualInFlight.current === 0) setRefreshing(false);
      }
    },
    [queryClient],
  );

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
