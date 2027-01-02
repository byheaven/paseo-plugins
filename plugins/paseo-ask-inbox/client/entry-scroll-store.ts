import { createHostToggleStore } from "./host-toggle-store";

const store = createHostToggleStore("paseo-ask-inbox.entry-scroll-store.v1");

export const attachEntryScrollStorage = store.attachStorage;
export const isScrollToLatestReplyTopEnabled = store.isEnabled;
export const useScrollToLatestReplyTopEnabled = store.useEnabled;
export const setScrollToLatestReplyTopEnabled = store.setByUser;
export const syncScrollToLatestReplyTopEnabled = store.syncFromHost;
export const resetEntryScrollStoreForTests = store.resetForTests;
