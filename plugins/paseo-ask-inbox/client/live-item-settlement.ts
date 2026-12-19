import { useEffect, useRef, useState } from "react";
import type { InboxItem } from "../shared/types";
import { useAnnotationSession } from "./chat-annotation-store";
import {
  probeLiveItemSettlementDetails,
  watchLiveItemConversation,
  type LiveItemSettlementOutcome,
} from "./inbox-data";
import {
  matchesLocalPermissionIntent,
  matchesLocalReplyIntent,
  type ObservedHumanReply,
} from "./local-action-tracker";
import { createSettlementGate } from "./settlement-gate";

const SETTLE_RETRY_MS = 3_000;
const MAX_DEPARTED_RETRIES = 4;

export interface UseLiveItemSettlementOptions {
  readonly item: InboxItem;
  readonly departed: boolean;
  readonly successor: InboxItem | null;
  readonly canWatch: boolean;
  readonly busyFpRef: { readonly current: string | null };
  readonly busyDoneSeq: number;
  readonly onReplied: (item: InboxItem, localAction: boolean) => void;
  readonly onResolved: (item: InboxItem, localAction: boolean) => void;
  readonly onClosed: (item: InboxItem) => void;
  readonly onSuperseded: (successor: InboxItem) => void;
}

/**
 * Watches any Inbox item open in single-column AgentChat for direct human replies, native
 * permission/question resolutions, or external closures. Keeps a departed item mounted just long
 * enough to distinguish verified local completions (which advance and return to Flow when empty)
 * from cross-device or external closures (which settle silently), while never closing or
 * advancing away from unsent inline annotation drafts.
 */
export function useLiveItemSettlement({
  item,
  departed,
  successor,
  canWatch,
  busyFpRef,
  busyDoneSeq,
  onReplied,
  onResolved,
  onClosed,
  onSuperseded,
}: UseLiveItemSettlementOptions): void {
  const hasUnsentNotes = useAnnotationSession(item.serverId, item.agentId).pending.length > 0;
  const [verdict, setVerdict] = useState<{
    fingerprint: string;
    outcome: LiveItemSettlementOutcome;
    reply?: ObservedHumanReply;
    gen: number;
  } | null>(null);
  const callbacks = useRef({ onReplied, onResolved, onClosed, onSuperseded });
  callbacks.current = { onReplied, onResolved, onClosed, onSuperseded };
  const departedRef = useRef(departed);
  departedRef.current = departed;
  const successorRef = useRef(successor);
  successorRef.current = successor;
  const gateRef = useRef(createSettlementGate());
  const checkTriggerRef = useRef<((force?: boolean) => void) | null>(null);
  const pendingWhileBusyRef = useRef(false);
  const departedRetryCountRef = useRef(0);

  useEffect(() => {
    gateRef.current.resetForItem();
    pendingWhileBusyRef.current = false;
    departedRetryCountRef.current = 0;
    setVerdict(null);
  }, [item.fingerprint]);

  useEffect(() => {
    if (!canWatch) return;
    let live = true;
    let checking = false;
    let recheck = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const isBusyThis = () => busyFpRef.current === item.fingerprint;

    const scheduleBoundedRetry = () => {
      if (departedRetryCountRef.current >= MAX_DEPARTED_RETRIES) {
        if (!successorRef.current) {
          setVerdict({
            fingerprint: item.fingerprint,
            outcome: "closed",
            gen: gateRef.current.beginCheck(),
          });
        }
        return;
      }
      departedRetryCountRef.current += 1;
      retry ??= setTimeout(() => {
        retry = undefined;
        void check();
      }, SETTLE_RETRY_MS);
    };

    const check = async () => {
      if (isBusyThis()) {
        pendingWhileBusyRef.current = true;
        return;
      }
      if (checking) {
        recheck = true;
        return;
      }
      checking = true;
      const startedGen = gateRef.current.beginCheck();
      const result = await probeLiveItemSettlementDetails(item).catch(() => null);
      checking = false;
      if (!live) return;
      if (isBusyThis()) {
        pendingWhileBusyRef.current = true;
        return;
      }
      if (result) {
        const { outcome, reply } = result;
        if (gateRef.current.accepts(outcome, startedGen)) {
          setVerdict({
            fingerprint: item.fingerprint,
            outcome,
            ...(reply ? { reply } : {}),
            gen: startedGen,
          });
        }
        if (departedRef.current && outcome === "open" && !successorRef.current) {
          scheduleBoundedRetry();
        }
      } else if (departedRef.current) {
        scheduleBoundedRetry();
      }
      if (recheck) {
        recheck = false;
        void check();
      }
    };

    checkTriggerRef.current = () => {
      void check();
    };
    const stopWatching = watchLiveItemConversation(item, () => void check());
    return () => {
      live = false;
      checkTriggerRef.current = null;
      clearTimeout(retry);
      stopWatching();
    };
  }, [canWatch, item.fingerprint, busyFpRef]);

  useEffect(() => {
    if (!departed) return;
    departedRetryCountRef.current = 0;
    gateRef.current.markDeparted();
    setVerdict((prev) =>
      prev && (prev.outcome === "replied" || prev.outcome === "resolved") ? prev : null,
    );
    if (canWatch) checkTriggerRef.current?.(true);
  }, [canWatch, departed, item.fingerprint]);

  useEffect(() => {
    if (busyDoneSeq === 0 || !canWatch) return;
    if (pendingWhileBusyRef.current || departedRef.current) {
      pendingWhileBusyRef.current = false;
      checkTriggerRef.current?.(true);
    }
  }, [busyDoneSeq, canWatch]);

  useEffect(() => {
    if (!verdict || verdict.fingerprint !== item.fingerprint) return;
    if (verdict.outcome === "replied") {
      if (!hasUnsentNotes) {
        const localAction = matchesLocalReplyIntent(
          item.serverId,
          item.agentId,
          verdict.reply,
          Date.now(),
        );
        callbacks.current.onReplied(item, localAction);
      }
    } else if (verdict.outcome === "resolved") {
      if (!hasUnsentNotes) {
        const requestId =
          item.kind === "permission" || item.kind === "native-question" ? item.requestId : "";
        const localAction = matchesLocalPermissionIntent(
          item.serverId,
          item.agentId,
          requestId,
          Date.now(),
        );
        callbacks.current.onResolved(item, localAction);
      }
    } else if (verdict.outcome === "closed") {
      if (!hasUnsentNotes && gateRef.current.accepts("closed", verdict.gen)) {
        callbacks.current.onClosed(item);
      }
    } else if (departed && successor && gateRef.current.accepts("open", verdict.gen)) {
      callbacks.current.onSuperseded(successor);
    }
  }, [departed, verdict, hasUnsentNotes, item.fingerprint, successor?.fingerprint]);
}
