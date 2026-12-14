import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { routerPreviewRpc, type RouterPreviewOutput } from "../shared/rpc";
import type { SmartRouterConfig } from "../shared/settings";
import { stableKey } from "./config-edit";

export interface RouterPreviewState {
  data: RouterPreviewOutput | null;
  error: string | null;
  /** True until the first answer for the current config arrives. */
  pending: boolean;
  refreshing: boolean;
  /** Re-reads live quota from every provider, bypassing the daemon's usage cache. */
  refresh(): Promise<void>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Dry-runs `config` on the daemon: every route's live winner, the host's engines, live quota, and
 * recent decisions. Passing null pauses it. Answers to superseded configs are dropped.
 */
export function useRouterPreview(
  config: SmartRouterConfig | null,
  options: { debounceMs?: number; pollMs?: number } = {},
): RouterPreviewState {
  const { debounceMs = 0, pollMs = 0 } = options;
  const preview = useRpc(routerPreviewRpc);
  const previewRef = useRef(preview);
  previewRef.current = preview;

  const key = useMemo(() => (config ? stableKey(config) : null), [config]);
  const configRef = useRef(config);
  configRef.current = config;

  const [data, setData] = useState<RouterPreviewOutput | null>(null);
  const [answeredKey, setAnsweredKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const sequence = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async (refreshUsage: boolean) => {
    const draftConfig = configRef.current;
    if (!draftConfig) return;
    const requestKey = stableKey(draftConfig);
    const id = ++sequence.current;
    try {
      const result = await previewRef.current({
        draftConfig,
        ...(refreshUsage ? { refreshUsage: true } : {}),
      });
      if (!mounted.current || id !== sequence.current) return;
      setData(result);
      setAnsweredKey(requestKey);
      setError(null);
    } catch (cause) {
      if (!mounted.current || id !== sequence.current) return;
      setAnsweredKey(requestKey);
      setError(messageOf(cause));
    }
  }, []);

  useEffect(() => {
    if (key === null) return;
    if (debounceMs <= 0) {
      void run(false);
      return;
    }
    const timer = setTimeout(() => void run(false), debounceMs);
    return () => clearTimeout(timer);
  }, [key, debounceMs, run]);

  useEffect(() => {
    if (key === null || pollMs <= 0) return;
    const timer = setInterval(() => void run(false), pollMs);
    return () => clearInterval(timer);
  }, [key, pollMs, run]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await run(true);
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  }, [run]);

  return {
    data,
    error,
    pending: key !== null && answeredKey !== key,
    refreshing,
    refresh,
  };
}
