import type { InboxViewMode } from "./types";

export type InboxNavigationViewParam = "pending" | "history" | "auto";

export function resolveSidebarTargetView(params: {
  readonly isLoading: boolean;
  readonly pendingCount: number;
}): InboxViewMode {
  return !params.isLoading && params.pendingCount === 0 ? "history" : "pending";
}

export function resolveEntryParamViewMode(params: {
  readonly viewParam: unknown;
  readonly hasAgentTarget: boolean;
  readonly isLoading: boolean;
  readonly pendingCount: number;
}): { readonly settled: boolean; readonly viewMode: InboxViewMode | null } {
  if (params.hasAgentTarget) {
    return { settled: true, viewMode: "pending" };
  }
  if (params.viewParam === "history") {
    return { settled: true, viewMode: "history" };
  }
  if (params.viewParam === "pending") {
    return { settled: true, viewMode: "pending" };
  }
  if (params.viewParam === "auto") {
    if (params.isLoading) {
      return { settled: false, viewMode: null };
    }
    return {
      settled: true,
      viewMode: params.pendingCount === 0 ? "history" : "pending",
    };
  }
  return { settled: true, viewMode: null };
}
