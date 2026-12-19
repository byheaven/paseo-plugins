import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { InboxItem } from "../shared/types";
import {
  hasHydratedAnnotationSession,
  hasUnsyncedPendingAnnotations,
  readAnnotationSession,
  subscribeChatAnnotations,
} from "./chat-annotation-store";
import { hasVisibleDraft, useDraftStoreVersion } from "./draft-store";

/**
 * Fingerprints of items with unsent work: a card's draft, any unmigrated legacy report draft,
 * or unsent notes in a report's chat (including host-indexed notes on cold start).
 */
export function useUnsentWork(
  items: readonly InboxItem[],
  remotePendingAnnotationAgents?: ReadonlySet<string>,
): ReadonlySet<string> {
  const draftVersion = useDraftStoreVersion();
  const readNoted = useCallback(
    () =>
      items
        .filter((item) => {
          if (item.kind !== "report") return false;
          if (readAnnotationSession(item.serverId, item.agentId).pending.length > 0) return true;
          if (hasUnsyncedPendingAnnotations(item.serverId, item.agentId)) return true;
          if (
            !hasHydratedAnnotationSession(item.serverId, item.agentId) &&
            remotePendingAnnotationAgents?.has(`${item.serverId}/${item.agentId}`)
          ) {
            return true;
          }
          return false;
        })
        .map((item) => item.fingerprint)
        .join("\n"),
    [items, remotePendingAnnotationAgents],
  );
  const noted = useSyncExternalStore(subscribeChatAnnotations, readNoted, readNoted);
  return useMemo(() => {
    void draftVersion;
    const drafted = items.filter((item) => hasVisibleDraft(item.fingerprint));
    return new Set([
      ...drafted.map((item) => item.fingerprint),
      ...(noted ? noted.split("\n") : []),
    ]);
  }, [draftVersion, items, noted]);
}
