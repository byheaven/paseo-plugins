import { keepPreviousData, type UseQueryOptions } from "@tanstack/react-query";
import type { DashboardRange, HostDashboardSnapshot } from "../shared/config";
import type { RegisteredHostBridge } from "./rpc-bridge";

const DASHBOARD_HOST_TIMEOUT_MS = 8_000;

class HostDashboardTimeoutError extends Error {}
class DashboardPending extends Error {}

export function dashboardQuery(
  bridge: Pick<RegisteredHostBridge, "hostId" | "fetchDashboard">,
  range: DashboardRange,
  timeoutMs = DASHBOARD_HOST_TIMEOUT_MS,
): UseQueryOptions<HostDashboardSnapshot> {
  return {
    queryKey: ["paseo-idle-compact", "dashboard", range, bridge.hostId],
    queryFn: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          bridge.fetchDashboard(range, true),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new HostDashboardTimeoutError()), timeoutMs);
          }),
        ]);
        if ("pending" in result) throw new DashboardPending();
        return result;
      } finally {
        clearTimeout(timer);
      }
    },
    retry: (attempt, error) => error instanceof DashboardPending && attempt < 30,
    retryDelay: 1_000,
    refetchInterval: ({ state }) =>
      !state.error && state.data?.refreshState === "refreshing" ? 1_500 : 60_000,
    placeholderData: keepPreviousData,
  };
}

export function popoverStatusQueryKey(hostId: string, agentId: string) {
  return ["paseo-idle-compact", "popover", hostId, agentId] as const;
}

export function dashboardIssue(data: HostDashboardSnapshot | undefined, error: unknown) {
  if (error instanceof HostDashboardTimeoutError) return "timeout";
  if (error || data?.refreshState === "failed") return "failed";
  return null;
}
