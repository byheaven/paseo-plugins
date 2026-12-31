import type { PluginComposer, PluginPaseoApi } from "@getpaseo/plugin/client";
import { createContext, useContext, type Context } from "react";
import type { AskCardData } from "../shared/ask-card";
import type { AnnotationReportTarget } from "./chat-annotation-store";

/** What only a component inside the conversation can reach: the host that owns it. */
export interface EmbeddedChatConnection {
  readonly paseo: PluginPaseoApi;
  readonly getComposer: () => PluginComposer | undefined;
  readonly hasComposerText: boolean;
  readonly canSend: boolean;
}

export interface EmbeddedCardSettledEvent {
  readonly fingerprint: string;
  readonly status: "answered" | "dismissed" | "stale";
  readonly answerText?: string;
  readonly message?: string;
}

export interface EmbeddedChatSlot {
  /** False where the pane cannot place a bar over the chat; the chat then shows its own. */
  readonly pinsBar: boolean;
  readonly connect: (connection: EmbeddedChatConnection | null) => void;
  /** Focuses this pane's own embedded composer in place without navigating to an agent tab. */
  readonly focusComposer?: () => boolean;
  /** Card id selected in the surrounding Inbox so multi-card chat footers stay in sync. */
  readonly preferredCardId?: string | null;
  readonly noticeCard?: AskCardData | null;
  /** Syncs footer card tab switches back into the surrounding Inbox selection. */
  readonly onSelectCard?: (cardId: string) => void;
  /** Notifies an enclosing Inbox pane when an inline ask card settles inside embedded chat. */
  readonly onCardSettled?: (event: EmbeddedCardSettledEvent) => void;
  /** Registers in-flight submit/dismiss activity on an inline ask card so live settlement pauses. */
  readonly onCardBusyChange?: (fingerprint: string, busy: boolean) => void;
  readonly onAnnotationSelectionChange?: (active: boolean) => void;
  /** Present when embedded chat displays an unread scheduled report so async annotation delivery settles it on the host. */
  readonly reportTarget?: AnnotationReportTarget;
  /** Called immediately on durable annotation ACK so an enclosing report pane can advance without waiting for cold boot. */
  readonly onAnnotationsAccepted?: () => void;
  /** Reports non-empty -> empty composer transitions observed inside the conversation's own host bundle. */
  readonly onComposerSubmit?: (text: string) => void;
  /** Returns true once when an enclosing Inbox action programmatically cleared the composer (not a user send). */
  readonly consumeSuppressedComposerClear?: () => boolean;
}

const SLOT_CONTEXT_KEY = Symbol.for("paseo-ask-inbox.embedded-chat-slot.v1");

// The pane comes from the Inbox's host and the chat footer from the conversation's host, which are
// separate copies of this bundle. They meet through one shared context.
const shared = globalThis as typeof globalThis & {
  [SLOT_CONTEXT_KEY]?: Context<EmbeddedChatSlot | null>;
};
shared[SLOT_CONTEXT_KEY] ??= createContext<EmbeddedChatSlot | null>(null);
export const EmbeddedChatSlotContext = shared[SLOT_CONTEXT_KEY];

export function useEmbeddedChatSlot(): EmbeddedChatSlot | null {
  return useContext(EmbeddedChatSlotContext);
}
