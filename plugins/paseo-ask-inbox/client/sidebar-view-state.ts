import { useLayoutEffect, useSyncExternalStore } from "react";

interface SharedSidebarViewState {
  activeCount: number;
  listeners: Set<() => void>;
}

const STATE_KEY = Symbol.for("paseo-ask-inbox.sidebar-view-state.v1");

const sharedGlobal = globalThis as typeof globalThis & {
  [STATE_KEY]?: SharedSidebarViewState;
};

function getSharedState(): SharedSidebarViewState {
  if (!sharedGlobal[STATE_KEY]) {
    sharedGlobal[STATE_KEY] = {
      activeCount: 0,
      listeners: new Set<() => void>(),
    };
  }
  return sharedGlobal[STATE_KEY];
}

function notify(state: SharedSidebarViewState): void {
  for (const listener of state.listeners) {
    listener();
  }
}

export function acquireInboxSidebarView(): () => void {
  const state = getSharedState();
  state.activeCount += 1;
  if (state.activeCount === 1) {
    notify(state);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.activeCount = Math.max(0, state.activeCount - 1);
    if (state.activeCount === 0) {
      notify(state);
    }
  };
}

export function isInboxSidebarViewActive(): boolean {
  return getSharedState().activeCount > 0;
}

function subscribe(listener: () => void): () => void {
  const state = getSharedState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function useRegisterInboxSidebarView(): void {
  useLayoutEffect(() => acquireInboxSidebarView(), []);
}

export function useIsInboxSidebarViewActive(): boolean {
  return useSyncExternalStore(subscribe, isInboxSidebarViewActive, isInboxSidebarViewActive);
}
